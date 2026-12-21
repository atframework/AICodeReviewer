import { z } from "zod";

import type { ConfigEntityKind } from "./config-format.js";
import { isPlainObject } from "./utils.js";

/**
 * Permanent config field inventory and the schema walk that keeps it
 * complete (architecture §3.16, test U24): every schema-accepted leaf has exactly one
 * inventory row carrying value kind, default, source ownership, inheritance,
 * capability, resolver, consumer, UI control, and test id. The walker uses
 * Zod 4 definitions and public accessors for this audit gate, and fails closed
 * on schema constructs it does not understand, so new fields cannot slip past
 * the inventory gate unnoticed.
 *
 * `wired`/`consumer` reflect the audited runtime state (2026-09-13):
 * schema acceptance alone never marks a field wired. Unwired fields carry a
 * `status` and must not be exposed as editable until their wiring lands.
 */

// ---------------------------------------------------------------------------
// Schema walker
// ---------------------------------------------------------------------------

export interface SchemaFieldLeaf {
  /** Canonical schema path: object keys dotted, `[]` after arrays, `*` for records. */
  readonly path: string;
  /** Stable inventory type label (ZodString, ZodEnum, ZodNever, …). */
  readonly typeName: string;
  /** True when the schema declares a default for this exact path. */
  readonly hasDefault: boolean;
  /** Schema default value (only present when hasDefault). */
  readonly defaultValue?: unknown;
  /** Enum options for ZodEnum leaves. */
  readonly enumValues?: readonly string[];
}

type Schema = z.core.SomeType;

interface UnwrapResult {
  readonly schema: Schema;
  readonly hasDefault: boolean;
  readonly defaultValue?: unknown;
}

function unwrapSchema(schema: Schema): UnwrapResult {
  let current = schema;
  let hasDefault = false;
  let defaultValue: unknown;
  for (;;) {
    if (current instanceof z.ZodDefault || current instanceof z.ZodPrefault) {
      if (!hasDefault) {
        hasDefault = true;
        defaultValue = current._zod.def.defaultValue;
      }
      current = current.unwrap();
      continue;
    }
    if (
      current instanceof z.ZodOptional ||
      current instanceof z.ZodExactOptional ||
      current instanceof z.ZodNullable ||
      current instanceof z.ZodCatch ||
      current instanceof z.ZodReadonly ||
      current instanceof z.ZodLazy
    ) {
      current = current.unwrap();
      continue;
    }
    if (current instanceof z.ZodPipe) {
      current = current.out;
      continue;
    }
    if (defaultValue === undefined) {
      return { schema: current, hasDefault };
    }
    return { schema: current, hasDefault, defaultValue };
  }
}

const PRIMITIVE_LEAF_TYPES: ReadonlySet<string> = new Set([
  "string",
  "number",
  "boolean",
  "enum",
  "literal",
  "never",
  "unknown",
  "any",
  "void",
  "undefined",
  "null",
  "date",
  "bigint",
]);

function schemaTypeName(schema: Schema): string {
  switch (schema._zod.def.type) {
    case "string":
      return "ZodString";
    case "number":
      return "ZodNumber";
    case "boolean":
      return "ZodBoolean";
    case "enum":
      return "ZodEnum";
    case "literal":
      return "ZodLiteral";
    case "never":
      return "ZodNever";
    case "unknown":
      return "ZodUnknown";
    case "any":
      return "ZodAny";
    case "void":
      return "ZodVoid";
    case "undefined":
      return "ZodUndefined";
    case "null":
      return "ZodNull";
    case "date":
      return "ZodDate";
    case "bigint":
      return "ZodBigInt";
    default:
      return schema._zod.def.type;
  }
}

function joinSchemaPath(parts: readonly string[]): string {
  let out = "";
  for (const part of parts) {
    if (part === "[]") {
      out += "[]";
    } else {
      out = out === "" ? part : `${out}.${part}`;
    }
  }
  return out;
}

function stringEnumValues(
  values: Iterable<unknown>,
  path: readonly string[],
): readonly string[] {
  const result: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") {
      throw new TypeError(
        `collectSchemaFieldPaths: non-string enum value at ${joinSchemaPath(path)}.`,
      );
    }
    result.push(value);
  }
  return result;
}

function leafFrom(
  path: readonly string[],
  unwrapped: UnwrapResult,
  typeName: string,
): SchemaFieldLeaf {
  const base = {
    path: joinSchemaPath(path),
    typeName,
    hasDefault: unwrapped.hasDefault,
  };
  const withDefault =
    unwrapped.hasDefault && unwrapped.defaultValue !== undefined
      ? { ...base, defaultValue: unwrapped.defaultValue }
      : base;
  if (unwrapped.schema instanceof z.ZodEnum) {
    return {
      ...withDefault,
      enumValues: stringEnumValues(unwrapped.schema.options, path),
    };
  }
  if (unwrapped.schema instanceof z.ZodLiteral) {
    return {
      ...withDefault,
      enumValues: stringEnumValues(unwrapped.schema.values, path),
    };
  }
  return withDefault;
}

/**
 * Collects the settable leaf paths of a config schema. Unions of primitives,
 * arrays of primitives, passthrough objects, and open records are leaves
 * (managed as a whole, e.g. trust_proxy or tool_choice). Unions and
 * discriminated unions with structural options are merged per option: every
 * option's sub-leaves surface under the union's path, same-path options must
 * agree on the leaf type, and literal discriminators aggregate their values
 * into the merged enum values.
 */
export function collectSchemaFieldPaths(
  root: z.ZodType,
): readonly SchemaFieldLeaf[] {
  const leaves: SchemaFieldLeaf[] = [];

  const optionIsLeafLike = (option: Schema): boolean => {
    const inner = unwrapSchema(option).schema;
    if (PRIMITIVE_LEAF_TYPES.has(inner._zod.def.type)) {
      return true;
    }
    if (inner instanceof z.ZodArray) {
      const element = unwrapSchema(inner.element).schema;
      return PRIMITIVE_LEAF_TYPES.has(element._zod.def.type);
    }
    if (inner instanceof z.ZodObject) {
      // Strip objects have no catchall and strict objects use ZodNever;
      // anything else is an opaque managed surface.
      const catchall = inner._zod.def.catchall;
      if (catchall !== undefined && catchall._zod.def.type !== "never") {
        return true;
      }
      // Strict objects are value leaves only when every field is a
      // primitive scalar (e.g. the exact/glob/regex matcher alternatives);
      // otherwise the union mixes structural containers and stays guarded.
      return Object.values(inner.shape).every((field) =>
        PRIMITIVE_LEAF_TYPES.has(unwrapSchema(field).schema._zod.def.type),
      );
    }
    // Open maps (e.g. tool_choice function payloads) are opaque too.
    return inner instanceof z.ZodRecord;
  };

  const mergeUnionOptions = (
    options: readonly Schema[],
    path: readonly string[],
  ): void => {
    const merged = new Map<string, SchemaFieldLeaf>();
    for (const option of options) {
      const start = leaves.length;
      visit(option, [...path], undefined);
      const optionLeaves = leaves.splice(start);
      for (const leaf of optionLeaves) {
        const existing = merged.get(leaf.path);
        if (existing === undefined) {
          merged.set(leaf.path, leaf);
          continue;
        }
        if (existing.typeName !== leaf.typeName) {
          throw new TypeError(
            `collectSchemaFieldPaths: union options disagree on leaf type at ${leaf.path} (${existing.typeName} vs ${leaf.typeName}).`,
          );
        }
        if (
          existing.enumValues !== undefined ||
          leaf.enumValues !== undefined
        ) {
          const values = [
            ...(existing.enumValues ?? []),
            ...(leaf.enumValues ?? []),
          ];
          merged.set(leaf.path, {
            ...existing,
            enumValues: [...new Set(values)],
          });
        }
      }
    }
    for (const leaf of merged.values()) {
      leaves.push(leaf);
    }
  };

  const visit = (
    schema: Schema,
    path: string[],
    inheritedDefault: unknown,
  ): void => {
    const unwrapped = unwrapSchema(schema);
    // An ancestor's explicit value becomes this field's input; its own
    // default runs only when that input is undefined, as in Zod parsing.
    const effective: UnwrapResult =
      inheritedDefault === undefined
        ? unwrapped
        : {
            schema: unwrapped.schema,
            hasDefault: true,
            defaultValue: inheritedDefault,
          };
    const node = effective.schema;

    if (PRIMITIVE_LEAF_TYPES.has(node._zod.def.type)) {
      leaves.push(leafFrom(path, effective, schemaTypeName(node)));
      return;
    }
    if (node instanceof z.ZodObject) {
      const childDefaults =
        effective.hasDefault && isPlainObject(effective.defaultValue)
          ? effective.defaultValue
          : undefined;
      for (const [key, child] of Object.entries(node.shape)) {
        visit(child, [...path, key], childDefaults?.[key]);
      }
      return;
    }
    if (node instanceof z.ZodArray) {
      const element = unwrapSchema(node.element);
      if (PRIMITIVE_LEAF_TYPES.has(element.schema._zod.def.type)) {
        leaves.push(
          leafFrom(path, effective, `${schemaTypeName(element.schema)}[]`),
        );
        return;
      }
      visit(node.element, [...path, "[]"], undefined);
      return;
    }
    if (node instanceof z.ZodRecord) {
      visit(node.valueType, [...path, "*"], undefined);
      return;
    }
    if (node instanceof z.ZodUnion || node instanceof z.ZodDiscriminatedUnion) {
      const options = node.options;
      if (options.every(optionIsLeafLike)) {
        leaves.push(leafFrom(path, effective, "union"));
        return;
      }
      mergeUnionOptions(options, path);
      return;
    }
    throw new TypeError(
      `collectSchemaFieldPaths: unsupported schema type ${node._zod.def.type} at ${joinSchemaPath(path)}.`,
    );
  };

  visit(root, [], undefined);
  return leaves;
}

// ---------------------------------------------------------------------------
// Field inventory
// ---------------------------------------------------------------------------

export type ConfigUiControlKind =
  | "text"
  | "document"
  | "number"
  | "toggle"
  | "select"
  | "multiselect"
  | "ordered-list"
  | "map"
  | "secret-ref"
  | "secret-value"
  | "matcher"
  | "path-template";

export type ConfigFieldOwnership = "bootstrap" | "business" | "entity";

export type ConfigInheritanceLayer =
  "global" | "defaults" | "workspace" | "route";

export type ConfigFieldValueKind =
  | "string"
  | "number"
  | "boolean"
  | "enum"
  | "string[]"
  | "number[]"
  | "enum[]"
  | "record"
  | "union"
  | "never";

/** Maps a walker typeName to the inventory value kind (U24 asserts equality). */
export function valueKindFromSchemaType(
  typeName: string,
): ConfigFieldValueKind {
  switch (typeName) {
    case "ZodString":
      return "string";
    case "ZodNumber":
      return "number";
    case "ZodBoolean":
      return "boolean";
    case "ZodEnum":
    case "ZodNativeEnum":
    case "ZodLiteral":
      return "enum";
    case "ZodString[]":
      return "string[]";
    case "ZodNumber[]":
      return "number[]";
    case "ZodEnum[]":
      return "enum[]";
    case "ZodUnknown":
    case "ZodAny":
      return "record";
    case "union":
      return "union";
    case "ZodNever":
      return "never";
    default:
      throw new TypeError(
        `valueKindFromSchemaType: no mapping for ${typeName}.`,
      );
  }
}

export interface ConfigFieldSpec {
  /** Canonical schema path (collectSchemaFieldPaths) or managed passthrough path. */
  readonly path: string;
  readonly valueKind: ConfigFieldValueKind;
  readonly hasDefault: boolean;
  /** Static schema default; only present when hasDefault is true. */
  readonly defaultValue?: unknown;
  readonly ownership: ConfigFieldOwnership;
  readonly entityKind?: ConfigEntityKind;
  /** Layer this physical path belongs to. */
  readonly inheritance: readonly ConfigInheritanceLayer[];
  /** Canonical global path when this row is a defaults/workspace layer instance. */
  readonly chainOf?: string;
  /** declared = schema shape; passthrough = managed extension; removed = rejected legacy. */
  readonly schemaStatus: "declared" | "passthrough" | "removed";
  /** Kind-scoped applicability or capability limits (evidence-backed). */
  readonly capability?: string;
  /** Resolution function symbol, when the field participates in inheritance. */
  readonly resolver?: string;
  /** Runtime consumer `file:symbol`; omitted when schema-only. */
  readonly consumer?: string;
  /** True only when a runtime consumer provably reads the value. */
  readonly wired: boolean;
  /** Why the field is unwired or when wiring lands (e.g. "P4"). */
  readonly status?: string;
  readonly uiControl: ConfigUiControlKind;
  /** Acceptance test id from the workspace-config test plan. */
  readonly testId?: string;
}

const GLOBAL_ONLY = ["global"] as const;
const DEFAULTS_ONLY = ["defaults"] as const;
const WORKSPACE_ONLY = ["workspace"] as const;

interface RowSpec {
  /** Walker typeName (declared rows) or inventory-only kind marker. */
  readonly t: string;
  /** Schema default; presence means hasDefault. */
  readonly d?: unknown;
  readonly own: ConfigFieldOwnership;
  readonly ent?: ConfigEntityKind;
  readonly ss?: "passthrough" | "removed";
  readonly cap?: string;
  readonly res?: string;
  readonly con?: string;
  readonly wir: boolean;
  readonly st?: string;
  readonly ui: ConfigUiControlKind;
  readonly tid?: string;
}

function row(
  path: string,
  layer: readonly ConfigInheritanceLayer[],
  chainOf: string | undefined,
  s: RowSpec,
): ConfigFieldSpec {
  const workspaceEntity = path.startsWith("workspaces.instances.*.");
  return {
    path,
    valueKind: valueKindFromSchemaType(s.t),
    hasDefault: s.d !== undefined,
    ...(s.d !== undefined ? { defaultValue: s.d } : {}),
    ownership: workspaceEntity ? "entity" : s.own,
    ...(workspaceEntity
      ? { entityKind: "workspace" as const }
      : s.ent !== undefined
        ? { entityKind: s.ent }
        : {}),
    inheritance: layer,
    ...(chainOf !== undefined ? { chainOf } : {}),
    schemaStatus: s.ss ?? "declared",
    ...(s.cap !== undefined ? { capability: s.cap } : {}),
    ...(s.res !== undefined ? { resolver: s.res } : {}),
    ...(s.con !== undefined ? { consumer: s.con } : {}),
    wired: s.wir,
    ...(s.st !== undefined ? { status: s.st } : {}),
    uiControl: s.ui,
    ...(s.tid !== undefined ? { testId: s.tid } : {}),
  };
}

/** Global-layer row (no chain). */
const g = (path: string, s: RowSpec): ConfigFieldSpec =>
  row(path, GLOBAL_ONLY, undefined, s);

// ---------------------------------------------------------------------------
// review tree: identical shape at global / workspaces.defaults / instances.*
// ---------------------------------------------------------------------------

const REVIEW_CONSUMER =
  "packages/server/src/review-orchestrator.ts executeReviewInRunDirs";

/** [suffix, type, meta] — defaults (`d`) apply to the global row only. */
const REVIEW_TREE: readonly (readonly [string, string, Omit<RowSpec, "t">])[] =
  [
    [
      "languages_auto_detect",
      "ZodBoolean",
      {
        d: true,
        own: "business",
        wir: true,
        con: REVIEW_CONSUMER,
        ui: "toggle",
        tid: "H05",
      },
    ],
    [
      "include",
      "ZodString[]",
      {
        d: ["**/*"],
        own: "business",
        wir: true,
        con: "packages/core/src/review-policy.ts:applyReviewPathPolicy",
        ui: "multiselect",
        tid: "H05",
      },
    ],
    [
      "exclude",
      "ZodString[]",
      {
        d: ["**/vendor/**", "**/*.min.js", "**/*.lock"],
        own: "business",
        wir: true,
        con: "packages/core/src/review-policy.ts:applyReviewPathPolicy",
        ui: "multiselect",
        tid: "H05",
      },
    ],
    [
      "exclude_branches",
      "ZodString[]",
      {
        own: "business",
        wir: true,
        con: "packages/server/src/index.ts:handleReviewOrchestration",
        ui: "multiselect",
      },
    ],
    [
      "max_files",
      "ZodNumber",
      {
        d: 2000,
        own: "business",
        wir: true,
        con: REVIEW_CONSUMER,
        ui: "number",
        tid: "H05",
      },
    ],
    ...["max_task_requests", "max_task_tokens", "max_task_seconds"].map(
      key => [key, "ZodNumber", { own: "business", wir: true, con: "packages/server/src/review-recovery.ts", ui: "number" }] as const),
    [
      "max_patch_bytes",
      "ZodNumber",
      {
        d: 20971520,
        own: "business",
        wir: true,
        con: REVIEW_CONSUMER,
        ui: "number",
        tid: "H05",
      },
    ],
    [
      "incremental",
      "ZodBoolean",
      {
        d: true,
        own: "business",
        wir: true,
        con: REVIEW_CONSUMER,
        ui: "toggle",
        tid: "H05",
      },
    ],
    [
      "skip_lgtm",
      "ZodBoolean",
      {
        d: true,
        own: "business",
        wir: true,
        con: REVIEW_CONSUMER,
        ui: "toggle",
        tid: "H05",
      },
    ],
    [
      "output_language",
      "ZodString",
      {
        d: "zh-CN",
        own: "business",
        wir: true,
        con: "packages/server/src/bootstrap.ts review prompt options",
        ui: "select",
        tid: "H05",
      },
    ],
    [
      "commit_strategy",
      "ZodEnum",
      {
        d: "aggregate",
        own: "business",
        wir: true,
        con: "packages/server/src/review-commit-policy.ts",
        ui: "select",
        tid: "H05",
      },
    ],
    [
      "auto_commit.delay_seconds",
      "ZodNumber",
      {
        own: "business",
        wir: true,
        res: "resolveAutoCommitPolicy",
        con: "packages/core/src/auto-commit-policy.ts:resolveAutoCommitPolicy",
        ui: "number",
      },
    ],
    [
      "auto_commit.schedule.timezone",
      "ZodString",
      {
        own: "business",
        wir: true,
        res: "resolveAutoCommitPolicy",
        con: "packages/core/src/weekly-schedule.ts",
        ui: "text",
      },
    ],
    [
      "auto_commit.schedule.rules[].days",
      "ZodEnum[]",
      {
        own: "business",
        wir: true,
        res: "resolveAutoCommitPolicy",
        con: "packages/core/src/weekly-schedule.ts",
        ui: "multiselect",
      },
    ],
    [
      "auto_commit.schedule.rules[].windows[].start",
      "ZodString",
      {
        own: "business",
        wir: true,
        res: "resolveAutoCommitPolicy",
        con: "packages/core/src/weekly-schedule.ts",
        ui: "text",
      },
    ],
    [
      "auto_commit.schedule.rules[].windows[].end",
      "ZodString",
      {
        own: "business",
        wir: true,
        res: "resolveAutoCommitPolicy",
        con: "packages/core/src/weekly-schedule.ts",
        ui: "text",
      },
    ],
    [
      "auto_commit.exclude_sources[].id",
      "ZodString",
      {
        own: "business",
        wir: true,
        res: "resolveAutoCommitPolicy",
        con: "packages/core/src/auto-commit-exclusion.ts",
        ui: "text",
      },
    ],
    [
      "auto_commit.exclude_sources[].vcs",
      "ZodEnum",
      {
        own: "business",
        wir: true,
        res: "resolveAutoCommitPolicy",
        con: "packages/core/src/auto-commit-exclusion.ts",
        ui: "select",
      },
    ],
    [
      "auto_commit.include_branches",
      "ZodString[]",
      {
        own: "business",
        wir: true,
        res: "resolveAutoCommitPolicy",
        con: "packages/core/src/auto-commit-policy.ts",
        ui: "multiselect",
      },
    ],
    [
      "auto_commit.queued_timeout_hours",
      "ZodNumber",
      {
        own: "business",
        wir: true,
        res: "resolveAutoCommitPolicy",
        con: "packages/core/src/auto-commit-policy.ts",
        ui: "number",
      },
    ],
    [
      "pull_request.schedule.timezone",
      "ZodString",
      {
        own: "business",
        wir: true,
        res: "resolvePullRequestPolicy",
        con: "packages/core/src/weekly-schedule.ts",
        ui: "text",
      },
    ],
    [
      "pull_request.schedule.rules[].days",
      "ZodEnum[]",
      {
        own: "business",
        wir: true,
        res: "resolvePullRequestPolicy",
        con: "packages/core/src/weekly-schedule.ts",
        ui: "multiselect",
      },
    ],
    [
      "pull_request.schedule.rules[].windows[].start",
      "ZodString",
      {
        own: "business",
        wir: true,
        res: "resolvePullRequestPolicy",
        con: "packages/core/src/weekly-schedule.ts",
        ui: "text",
      },
    ],
    [
      "pull_request.schedule.rules[].windows[].end",
      "ZodString",
      {
        own: "business",
        wir: true,
        res: "resolvePullRequestPolicy",
        con: "packages/core/src/weekly-schedule.ts",
        ui: "text",
      },
    ],
    [
      "pull_request.include_target_branches",
      "ZodString[]",
      {
        own: "business",
        wir: true,
        res: "resolvePullRequestPolicy",
        con: "packages/core/src/pull-request-policy.ts",
        ui: "multiselect",
      },
    ],
    [
      "log_thinking",
      "ZodBoolean",
      {
        own: "business",
        wir: true,
        con: "packages/server/src/review-orchestrator.ts thinking log gate",
        ui: "toggle",
        tid: "H05",
      },
    ],
    [
      "git.allow_deepen",
      "ZodBoolean",
      {
        own: "business",
        wir: true,
        con: "packages/vcs/src/git.ts allowDeepen",
        ui: "toggle",
        tid: "H05",
      },
    ],
    [
      "labels.ignore",
      "ZodString[]",
      {
        own: "business",
        wir: true,
        res: "review labels resolver",
        con: "packages/server/src/bootstrap.ts review labels resolver",
        ui: "multiselect",
        tid: "H05",
      },
    ],
    [
      "labels.auto_tag",
      "ZodString",
      {
        own: "business",
        wir: true,
        res: "review labels resolver",
        con: "packages/server/src/bootstrap.ts review labels resolver",
        ui: "text",
        tid: "H05",
      },
    ],
    [
      "labels.reviewed_tag",
      "ZodString",
      {
        own: "business",
        wir: true,
        res: "review labels resolver",
        con: "packages/server/src/bootstrap.ts review labels resolver",
        ui: "text",
        tid: "H05",
      },
    ],
    [
      "problem_issue.max_recent_issues",
      "ZodNumber",
      {
        own: "business",
        wir: true,
        res: "resolveProblemIssueMaxRecentIssues",
        con: "packages/server/src/bootstrap.ts:resolveProblemIssueMaxRecentIssues",
        ui: "number",
        tid: "H05",
      },
    ],
    [
      "fetch_extra.max_bytes",
      "ZodNumber",
      {
        own: "business",
        wir: true,
        con: "packages/core/src/review-policy.ts:createReviewContextFetcher",
        ui: "number",
        tid: "H05",
      },
    ],
    [
      "fetch_extra.max_files",
      "ZodNumber",
      {
        own: "business",
        wir: true,
        con: "packages/core/src/review-policy.ts:createReviewContextFetcher",
        ui: "number",
        tid: "H05",
      },
    ],
    [
      "fetch_extra.allow_paths",
      "ZodString[]",
      {
        own: "business",
        wir: true,
        con: "packages/core/src/review-policy.ts:createReviewContextFetcher",
        ui: "multiselect",
        tid: "H05",
      },
    ],
    [
      "reflection.enabled",
      "ZodBoolean",
      {
        own: "business",
        wir: true,
        con: "packages/server/src/bootstrap.ts reflection wiring",
        ui: "toggle",
      },
    ],
    [
      "reflection.mode",
      "ZodEnum",
      {
        own: "business",
        wir: true,
        con: "packages/server/src/bootstrap.ts reflection wiring",
        ui: "select",
      },
    ],
    [
      "reflection.memory.max_size_kb",
      "ZodNumber",
      {
        own: "business",
        wir: true,
        con: "packages/store/src/reflection.ts:compactReflectionMemory",
        ui: "number",
        tid: "H05",
      },
    ],
    [
      "reflection.memory.max_entries",
      "ZodNumber",
      {
        own: "business",
        wir: true,
        con: "packages/store/src/reflection.ts:compactReflectionMemory",
        ui: "number",
      },
    ],
    [
      "reflection.memory.retention_days",
      "ZodNumber",
      {
        own: "business",
        wir: true,
        con: "packages/store/src/reflection.ts:compactReflectionMemory",
        ui: "number",
      },
    ],
  ];

/** exclude_sources match triples: author_name/author_email/committer_name/committer_email/user/client/author × glob/regex/ignore_case. */
const EXCLUDE_SOURCE_MATCH_FIELDS = [
  "author_name",
  "author_email",
  "committer_name",
  "committer_email",
  "user",
  "client",
  "author",
] as const;

const REVIEW_ROUTING_META = { own: "business", wir: true, con: "packages/server/src/bootstrap.ts:resolveRunOptions", tid: "A06" } as const;
const ROUTING_EVALUATION_META = { own: "business", wir: true, con: "packages/server/src/review-route-selection.ts", tid: "O02" } as const;
const AGENT_ORCHESTRATION_META = { own: "business", wir: true, con: "packages/server/src/agent-orchestration-runtime.ts", tid: "A06" } as const;

const REVIEW_TREE_EXPANDED: readonly (readonly [
  string,
  string,
  Omit<RowSpec, "t">,
])[] = [
  ...REVIEW_TREE,
  ["routing.enabled", "ZodBoolean", { ...REVIEW_ROUTING_META, ui: "toggle" }],
  ["routing.strategy_name", "ZodString", { ...REVIEW_ROUTING_META, ui: "text" }],
  ...["classifier_model_chain", "simple_model_chain", "complex_model_chain"].map(
    field => [`routing.${field}`, "ZodString", { ...REVIEW_ROUTING_META, ui: "select" }] as const),
  ["routing.orchestration.enabled", "ZodBoolean", { ...AGENT_ORCHESTRATION_META, ui: "toggle" }],
  ["routing.orchestration.strategy_name", "ZodString", { ...AGENT_ORCHESTRATION_META, ui: "text" }],
  ["routing.orchestration.mode", "ZodEnum", { ...AGENT_ORCHESTRATION_META, ui: "select" }],
  ["routing.orchestration.stages.*.model_chain", "ZodString", { ...AGENT_ORCHESTRATION_META, ui: "select" }],
  ["routing.orchestration.execution_tiers[].min_score", "ZodNumber", { ...AGENT_ORCHESTRATION_META, ui: "number" }],
  ["routing.orchestration.execution_tiers[].model_chain", "ZodString", { ...AGENT_ORCHESTRATION_META, ui: "select" }],
  ["routing.orchestration.max_parallel_nodes", "ZodNumber", { ...AGENT_ORCHESTRATION_META, ui: "number" }],
  ["routing.orchestration.memory.enabled", "ZodBoolean", { ...AGENT_ORCHESTRATION_META, ui: "toggle" }],
  ["routing.orchestration.memory.ttl_days", "ZodNumber", { ...AGENT_ORCHESTRATION_META, ui: "number" }],
  ["routing.evaluation.enabled", "ZodBoolean", { ...ROUTING_EVALUATION_META, ui: "toggle" }],
  ...["sample_rate", "simple_shadow_rate", "complex_simple_replay_rate"].map(
    field => [`routing.evaluation.${field}`, "ZodNumber", { ...ROUTING_EVALUATION_META, ui: "number" }] as const),
  ["routing.evaluation.min_effective_samples_per_tier", "ZodNumber", { ...ROUTING_EVALUATION_META,
    con: "packages/server/src/routing-route.ts:createRoutingStatsReader", ui: "number" }],
  ["routing.evaluation.candidate_daily_budget_usd", "union", { ...ROUTING_EVALUATION_META,
    con: "packages/server/src/candidate-shadow.ts", ui: "text" }],
  ["routing.evaluation.specialist_daily_budget_usd", "union", { ...ROUTING_EVALUATION_META,
    con: "packages/server/src/specialist-review.ts", ui: "text" }],
  ["routing.evaluation.candidate_context_enabled", "ZodBoolean", { ...ROUTING_EVALUATION_META,
    con: "packages/server/src/candidate-shadow.ts", ui: "toggle" }],
  ...["specialist_timeout_seconds", "specialist_max_attempts", "blind_audit_sample_rate", "blind_audit_daily_budget_usd"].map(
    field => [`routing.evaluation.${field}`, "ZodNumber", { ...ROUTING_EVALUATION_META,
      con: "packages/server/src/candidate-shadow.ts", ui: "number" }] as const),
  ["routing.evaluation.blind_audit_model_chain", "ZodString", { ...REVIEW_ROUTING_META, ui: "select" }],
  ["routing.evaluation.blind_audit_enabled", "ZodBoolean", { ...ROUTING_EVALUATION_META,
    con: "packages/server/src/candidate-shadow.ts", ui: "toggle" }],
  ["routing.evaluation.specialist_max_roles", "ZodNumber", { ...ROUTING_EVALUATION_META,
    con: "packages/server/src/review-business-risk.ts", ui: "number" }],
  ["routing.evaluation.specialist_extended", "ZodBoolean", { ...ROUTING_EVALUATION_META,
    con: "packages/server/src/review-business-risk.ts", ui: "toggle" }],
  ["routing.evaluation.specialist_data_paths", "ZodString[]", { ...ROUTING_EVALUATION_META,
    con: "packages/server/src/review-business-risk.ts", ui: "multiselect" }],
  ...["shadow_daily_budget_usd", "shadow_max_concurrency"].map(
    field => [`routing.evaluation.${field}`, "ZodNumber", { ...ROUTING_EVALUATION_META,
      con: "packages/server/src/review-route-shadow-worker.ts", ui: "number" }] as const),
  ...EXCLUDE_SOURCE_MATCH_FIELDS.flatMap(
    (field): readonly (readonly [string, string, Omit<RowSpec, "t">])[] => [
      [
        `auto_commit.exclude_sources[].match.${field}.glob`,
        "ZodString",
        {
          own: "business",
          wir: true,
          res: "resolveAutoCommitPolicy",
          con: "packages/core/src/auto-commit-exclusion.ts",
          ui: "text",
        },
      ],
      [
        `auto_commit.exclude_sources[].match.${field}.regex`,
        "ZodString",
        {
          own: "business",
          wir: true,
          res: "resolveAutoCommitPolicy",
          con: "packages/core/src/auto-commit-exclusion.ts",
          ui: "text",
        },
      ],
      [
        `auto_commit.exclude_sources[].match.${field}.ignore_case`,
        "ZodBoolean",
        {
          own: "business",
          wir: true,
          res: "resolveAutoCommitPolicy",
          con: "packages/core/src/auto-commit-exclusion.ts",
          ui: "toggle",
        },
      ],
    ],
  ),
];

function reviewApiRows(): ConfigFieldSpec[] {
  const owner = { own: "business", wir: true, con: "packages/server/src/review-api-auth.ts", tid: "B01" } as const;
  const tokenFields = [
    ["id", "ZodString", "text"], ["principal", "ZodString", "text"],
    ["scopes", "ZodEnum[]", "multiselect"], ["secret_env", "ZodString", "secret-ref"],
    ["secret.value", "ZodString", "secret-value"], ["expires_at", "ZodString", "text"],
    ["repo_refs", "ZodString[]", "ordered-list"],
  ] as const;
  return [
    g("review_api.enabled", { ...owner, t: "ZodBoolean", ui: "toggle" }),
    g("review_api.tokens[].workspaces[]", { ...owner, t: "union", ui: "matcher" }),
    row("workspaces.instances.*.review_api.branches.*", WORKSPACE_ONLY, undefined, { ...owner, t: "union", ui: "matcher" }),
    ...tokenFields.flatMap(([name, t, ui]) => [
      g(`review_api.tokens[].${name}`, { ...owner, t, ui }),
      row(`workspaces.instances.*.review_api.tokens[].${name}`, WORKSPACE_ONLY, undefined, { ...owner, t, ui }),
    ]),
  ];
}

function reviewTreeRows(): ConfigFieldSpec[] {
  const rows: ConfigFieldSpec[] = [];
  for (const [suffix, type, meta] of REVIEW_TREE_EXPANDED) {
    rows.push(
      row(`review.${suffix}`, GLOBAL_ONLY, undefined, { ...meta, t: type }),
    );
    for (const [prefix, layer] of [
      ["workspaces.defaults.review", DEFAULTS_ONLY],
      ["workspaces.instances.*.review", WORKSPACE_ONLY],
    ] as const) {
      const layered: RowSpec = { ...meta, t: type };
      // Layer instances never carry schema defaults of their own.
      delete (layered as { d?: unknown }).d;
      rows.push(row(`${prefix}.${suffix}`, layer, `review.${suffix}`, layered));
    }
  }
  return rows;
}

// ---------------------------------------------------------------------------
// outputs tree at workspaces.defaults / workspaces.instances.* (no global twin
// for line_comments/summary; channel_overrides mirror the global no_problems)
// ---------------------------------------------------------------------------

function workspaceOutputsRows(): ConfigFieldSpec[] {
  const rows: ConfigFieldSpec[] = [];
  const entries: readonly (readonly [
    string,
    string,
    Omit<RowSpec, "t">,
    string | undefined,
  ])[] = [
    [
      "line_comments",
      "ZodString[]",
      {
        own: "business",
        wir: true,
        res: "resolveOutputChannelNames",
        con: "packages/server/src/bootstrap.ts:resolveOutputChannelNames",
        ui: "multiselect",
      },
      undefined,
    ],
    [
      "summary",
      "ZodString[]",
      {
        own: "business",
        wir: true,
        res: "resolveOutputChannelNames",
        con: "packages/server/src/bootstrap.ts:resolveOutputChannelNames",
        ui: "multiselect",
      },
      undefined,
    ],
    [
      "no_problems.action",
      "ZodEnum",
      {
        own: "business",
        wir: true,
        res: "resolveNoProblemsAction",
        con: "packages/server/src/bootstrap.ts:resolveNoProblemsAction",
        ui: "select",
        tid: "R09",
      },
      "outputs.no_problems.action",
    ],
    [
      "no_findings",
      "ZodNever",
      {
        own: "business",
        wir: false,
        ss: "removed",
        st: "removed alias; rejected by schema",
        ui: "toggle",
        tid: "B03",
      },
      "outputs.no_findings",
    ],
    [
      "channel_overrides.*.no_problems.action",
      "ZodEnum",
      {
        own: "business",
        wir: true,
        res: "resolveNoProblemsAction",
        con: "packages/server/src/bootstrap.ts:resolveNoProblemsAction",
        cap: "per-channel override",
        ui: "select",
        tid: "R09",
      },
      "outputs.no_problems.action",
    ],
    [
      "channel_overrides.*.no_findings",
      "ZodNever",
      {
        own: "business",
        wir: false,
        ss: "removed",
        st: "removed alias; rejected by schema",
        ui: "toggle",
        tid: "B03",
      },
      "outputs.no_findings",
    ],
  ];
  for (const [prefix, layer] of [
    ["workspaces.defaults.outputs", DEFAULTS_ONLY],
    ["workspaces.instances.*.outputs", WORKSPACE_ONLY],
  ] as const) {
    for (const [suffix, type, meta, chain] of entries) {
      rows.push(row(`${prefix}.${suffix}`, layer, chain, { ...meta, t: type }));
    }
  }
  return rows;
}

// ---------------------------------------------------------------------------
// sandbox tree at workspaces.defaults / workspaces.instances.* (wired: P4
// merges the layers into the analysis selection consumed by the sandbox factory)
// ---------------------------------------------------------------------------

function workspaceSandboxRows(): ConfigFieldSpec[] {
  const meta: Omit<RowSpec, "t" | "ui"> = {
    own: "business",
    wir: true,
    res: "resolveAnalysisSelection",
    con: "packages/server/src/bootstrap.ts:sandboxFactory",
  };
  const entries: readonly (readonly [string, string, ConfigUiControlKind])[] = [
    ["kind", "ZodEnum", "select"],
    ["engine", "ZodEnum", "select"],
    ["image", "ZodString", "text"],
  ];
  const rows: ConfigFieldSpec[] = [];
  for (const [prefix, layer] of [
    ["workspaces.defaults.sandbox", DEFAULTS_ONLY],
    ["workspaces.instances.*.sandbox", WORKSPACE_ONLY],
  ] as const) {
    for (const [suffix, type, ui] of entries) {
      rows.push(
        row(`${prefix}.${suffix}`, layer, `agent.sandbox.${suffix}`, {
          ...meta,
          t: type,
          ui,
          tid: "H04",
        }),
      );
    }
  }
  return rows;
}

// ---------------------------------------------------------------------------
// context_repositories at workspaces.defaults / workspaces.instances.*
// ---------------------------------------------------------------------------

function workspaceAgentRows(): ConfigFieldSpec[] {
  const fields: readonly (readonly [string, RowSpec])[] = [
    [
      "timeout_seconds",
      { t: "ZodNumber", own: "business", wir: true, ui: "number" },
    ],
    [
      "auto_approve",
      { t: "ZodBoolean", own: "business", wir: true, ui: "toggle" },
    ],
    [
      "context_compaction.auto",
      { t: "ZodBoolean", own: "business", wir: true, ui: "toggle" },
    ],
    [
      "context_compaction.threshold_percent",
      { t: "ZodNumber", own: "business", wir: true, ui: "number" },
    ],
    [
      "context_compaction.trigger_tokens",
      { t: "ZodNumber", own: "business", wir: true, ui: "number" },
    ],
    [
      "context_compaction.prune",
      { t: "ZodBoolean", own: "business", wir: true, ui: "toggle" },
    ],
    [
      "web_search.enabled",
      { t: "ZodBoolean", own: "business", wir: true, ui: "toggle" },
    ],
    [
      "web_search.providers",
      { t: "ZodString[]", own: "business", wir: true, ui: "multiselect" },
    ],
    [
      "web_search.exclude",
      { t: "ZodString[]", own: "business", wir: true, ui: "multiselect" },
    ],
    [
      "web_search.timeout_seconds",
      { t: "ZodNumber", own: "business", wir: true, ui: "number" },
    ],
    [
      "web_search.credentials.*",
      {
        t: "union",
        own: "business",
        wir: true,
        ui: "secret-ref",
        cap: "env var name string or { value } literal",
      },
    ],
    ...["endpoint", "categories", "engines", "language"].map(
      (suffix) =>
        [
          `web_search.searxng.${suffix}`,
          { t: "ZodString", own: "business", wir: true, ui: "text" },
        ] as const,
    ),
    [
      "web_search.searxng.safesearch",
      { t: "ZodNumber", own: "business", wir: true, ui: "number" },
    ],
  ];
  return ["workspaces.defaults", "workspaces.instances.*"].flatMap((prefix) =>
    fields.map(([suffix, spec]) =>
      row(
        `${prefix}.agent.${suffix}`,
        prefix.endsWith("defaults") ? DEFAULTS_ONLY : WORKSPACE_ONLY,
        `agent.${suffix}`,
        {
          ...spec,
          con: "packages/server/src/bootstrap.ts:resolveRunOptions",
          tid: "H03",
        },
      ),
    ),
  );
}

/** Dynamic package IDs are edited in the Agent package panel, not generic leaf forms. */
function piPackageRows(): ConfigFieldSpec[] {
  const fields: readonly (readonly [string, string, ConfigUiControlKind, string])[] = [
    ["packages.*.source", "ZodString", "text", "pi-package-artifact.ts"],
    ["packages.*.version", "ZodString", "text", "pi-package-updates.ts"],
    ["packages.*.auto_update", "ZodBoolean", "toggle", "pi-package-updates.ts"],
    ["plugins.*.enabled", "ZodBoolean", "toggle", "pi-package-service.ts"],
    ["plugins.*.phases", "ZodEnum[]", "multiselect", "pi-package-service.ts"],
    ...["extensions", "skills", "prompts", "themes"].map(kind =>
      [`plugins.*.resources.${kind}`, "ZodString[]", "multiselect", "builtin-pi-packages.ts"] as const),
  ];
  const scopes = [["agent", GLOBAL_ONLY], ["workspaces.defaults.agent", DEFAULTS_ONLY],
    ["workspaces.instances.*.agent", WORKSPACE_ONLY]] as const;
  return [
    ...scopes.flatMap(([scope, layer]) => fields.map(([suffix, t, ui, file]) => row(
      `${scope}.${suffix}`, layer, scope === "agent" ? undefined : `agent.${suffix}`,
      {
        t, ui, own: "business", wir: true, tid: "G2",
        res: "packages/core/src/config-pi-packages.ts:mergePiPackagePolicies",
        cap: "Built-in Pi SDK, managed npm artifacts",
        con: `packages/${file === "builtin-pi-packages.ts" ? "agents" : "server"}/src/${file}`,
      },
    ))),
    g("agent.package_store.check_interval_hours", {
      t: "ZodNumber", ui: "number", own: "business", wir: true, tid: "G3", con: "packages/server/src/pi-package-updates.ts",
    }),
    g("agent.package_store.retry_delays_hours", {
      t: "ZodNumber[]", ui: "ordered-list", own: "business", wir: true, tid: "G3", con: "packages/server/src/pi-package-updates.ts",
    }),
  ];
}

function contextRepositoryRows(): ConfigFieldSpec[] {
  const con = "packages/server/src/bootstrap.ts context repositories resolver";
  const entries: readonly (readonly [
    string,
    string,
    Omit<RowSpec, "t" | "own" | "wir" | "con">,
  ])[] = [
    ["alias", "ZodString", { ui: "text" }],
    [
      "kind",
      "ZodEnum",
      { ui: "select", cap: "per-kind field exclusivity enforced by schema" },
    ],
    ["url", "ZodString", { ui: "text", cap: "git kinds" }],
    ["ref", "ZodString", { ui: "text", cap: "git kinds" }],
    ["token_env", "ZodString", { ui: "secret-ref", cap: "git kinds" }],
    [
      "token",
      "ZodString",
      {
        ui: "secret-value",
        cap: "git kinds; mutually exclusive with token_env",
      },
    ],
    ["repository_url", "ZodString", { ui: "text", cap: "svn only" }],
    ["revision", "union", { ui: "text", cap: "svn only" }],
    ["port", "ZodString", { ui: "text", cap: "p4 only" }],
    ["user_env", "ZodString", { ui: "secret-ref", cap: "p4 only" }],
    [
      "user",
      "ZodString",
      { ui: "text", cap: "p4 only; mutually exclusive with user_env" },
    ],
    ["ticket_env", "ZodString", { ui: "secret-ref", cap: "p4 only" }],
    [
      "ticket",
      "ZodString",
      {
        ui: "secret-value",
        cap: "p4 only; mutually exclusive with ticket_env",
      },
    ],
    ["password_env", "ZodString", { ui: "secret-ref", cap: "p4 only" }],
    [
      "password",
      "ZodString",
      {
        ui: "secret-value",
        cap: "p4 only; mutually exclusive with password_env",
      },
    ],
    ["depot_path", "ZodString", { ui: "text", cap: "p4 only" }],
    ["max_mb", "ZodNumber", { ui: "number" }],
  ];
  const rows: ConfigFieldSpec[] = [];
  for (const [prefix, layer, own, ent] of [
    [
      "workspaces.defaults.context_repositories[]",
      DEFAULTS_ONLY,
      "business",
      undefined,
    ],
    [
      "workspaces.instances.*.context_repositories[]",
      WORKSPACE_ONLY,
      "entity",
      "workspace",
    ],
  ] as const) {
    for (const [suffix, type, meta] of entries) {
      rows.push(
        row(`${prefix}.${suffix}`, layer, undefined, {
          ...meta,
          t: type,
          own: own as ConfigFieldOwnership,
          ...(ent !== undefined ? { ent: ent as ConfigEntityKind } : {}),
          wir: true,
          con,
        }),
      );
    }
  }
  return rows;
}

// ---------------------------------------------------------------------------
// llm.model_catalog.overrides.* — 58 declared metadata leaves, one consumer
// ---------------------------------------------------------------------------

// Catalog metadata fields. The same key set appears as declared leaves under
// llm.model_catalog.overrides.* and as consumed passthrough keys on provider
// records (MODEL_CATALOG_FIELD_KEY_MAP, bootstrap applyModelCatalogProviderFields).
export const MODEL_CATALOG_FIELD_ROWS: readonly (readonly [
  string,
  string,
  ConfigUiControlKind,
])[] = [
  ["catalog_id", "ZodString", "text"],
  ["context_window", "ZodNumber", "number"],
  ["max_input_tokens", "ZodNumber", "number"],
  ["max_output_tokens", "ZodNumber", "number"],
  ["cost_input_per_mtok", "ZodNumber", "number"],
  ["cost_output_per_mtok", "ZodNumber", "number"],
  ["cost_cache_read_per_mtok", "ZodNumber", "number"],
  ["cost_cache_write_per_mtok", "ZodNumber", "number"],
  ["cost_reasoning_per_mtok", "ZodNumber", "number"],
  ["cost_input_audio_per_mtok", "ZodNumber", "number"],
  ["cost_output_audio_per_mtok", "ZodNumber", "number"],
  ["supports_tool_call", "ZodBoolean", "toggle"],
  ["supports_attachment", "ZodBoolean", "toggle"],
  ["supports_vision", "ZodBoolean", "toggle"],
  ["supports_cache_prompt", "ZodBoolean", "toggle"],
  ["supports_reasoning", "ZodBoolean", "toggle"],
  ["supported_reasoning_efforts", "ZodEnum[]", "multiselect"],
  ["default_reasoning_effort", "ZodEnum", "select"],
  ["thinking_modes", "ZodString[]", "multiselect"],
  ["supports_interleaved_reasoning", "ZodBoolean", "toggle"],
  ["interleaved_reasoning_field", "ZodString", "text"],
  ["supports_structured_output", "ZodBoolean", "toggle"],
  ["supports_temperature", "ZodBoolean", "toggle"],
  ["supports_streaming", "ZodBoolean", "toggle"],
  ["supports_logprobs", "ZodBoolean", "toggle"],
  ["supports_search", "ZodBoolean", "toggle"],
  ["supports_computer_use", "ZodBoolean", "toggle"],
  ["native_tool_capabilities", "ZodString[]", "multiselect"],
  ["supported_request_parameters", "ZodString[]", "multiselect"],
  ["unsupported_request_parameters", "ZodString[]", "multiselect"],
  ["input_modalities", "ZodString[]", "multiselect"],
  ["output_modalities", "ZodString[]", "multiselect"],
  ["display_name", "ZodString", "text"],
  ["family", "ZodString", "text"],
  ["knowledge_cutoff", "ZodString", "text"],
  ["training_cutoff", "ZodString", "text"],
  ["release_date", "ZodString", "text"],
  ["last_updated", "ZodString", "text"],
  ["model_status", "ZodEnum", "select"],
  ["open_weights", "ZodBoolean", "toggle"],
  ["license", "ZodString", "text"],
  ["model_links.*", "ZodString", "text"],
  ["provider_display_name", "ZodString", "text"],
  ["provider_npm_package", "ZodString", "text"],
  ["provider_env_vars", "ZodString[]", "multiselect"],
  ["provider_api_base_url", "ZodString", "text"],
  ["provider_docs_url", "ZodString", "text"],
  ["provider_model_aliases", "ZodString[]", "multiselect"],
  ["provider_model_ids", "ZodString[]", "multiselect"],
  ["preferred_endpoint", "ZodString", "text"],
  ["latency_class", "ZodString", "text"],
  ["priority_tier_supported", "ZodBoolean", "toggle"],
  ["rate_limit_tier", "ZodString", "text"],
  ["concurrency_limit", "ZodNumber", "number"],
  ["throughput_hint_tokens_per_second", "ZodNumber", "number"],
];

function modelCatalogOverrideRows(): ConfigFieldSpec[] {
  const meta = {
    own: "business" as const,
    wir: true,
    res: "normalizeModelCatalogOverrides",
    con: "packages/server/src/bootstrap.ts:normalizeModelCatalogOverrides",
  };
  return MODEL_CATALOG_FIELD_ROWS.map(([suffix, type, ui]) =>
    row(`llm.model_catalog.overrides.*.${suffix}`, GLOBAL_ONLY, undefined, {
      ...meta,
      t: type,
      ui,
    }),
  );
}

/**
 * Provider-level catalog hints: llmProviderSchema is passthrough and
 * bootstrap.applyModelCatalogProviderFields reads every
 * MODEL_CATALOG_FIELD_KEY_MAP key from the raw provider record into the
 * ModelSpec. catalog_id is declared on the provider schema, so only the
 * passthrough remainder is emitted here.
 */
function providerCatalogFieldRows(): ConfigFieldSpec[] {
  return MODEL_CATALOG_FIELD_ROWS.filter(
    ([suffix]) => suffix !== "catalog_id",
  ).map(([suffix, , ui]) =>
    row(
      `llm.providers[].${suffix === "model_links.*" ? "model_links" : suffix}`,
      GLOBAL_ONLY,
      undefined,
      {
        t: "ZodUnknown",
        own: "entity",
        ent: "provider",
        ss: "passthrough",
        cap: "catalog hint consumed into ModelSpec (MODEL_CATALOG_FIELD_KEY_MAP)",
        con: "packages/server/src/bootstrap.ts:applyModelCatalogProviderFields",
        wir: true,
        ui: suffix === "model_links.*" ? "map" : ui,
      },
    ),
  );
}

// ---------------------------------------------------------------------------
// model chain entry overrides (schema-accepted; resolver wiring lands in P4)
// ---------------------------------------------------------------------------

const OVERRIDES_CONSUMER =
  "packages/server/src/bootstrap.ts:resolveModelSpecFromChain entry overrides merge";

function modelChainOverrideRows(): ConfigFieldSpec[] {
  const meta = {
    own: "entity" as const,
    ent: "model_group" as const,
    wir: true,
    con: OVERRIDES_CONSUMER,
    tid: "H02",
  };
  const entries: readonly (readonly [string, string, ConfigUiControlKind])[] = [
    ["extra_params.*", "ZodUnknown", "map"],
    ["extra_body.*", "ZodUnknown", "map"],
    ["extra_headers.*", "ZodString", "map"],
    ["reasoning_effort", "ZodEnum", "select"],
    ["thinking_level", "ZodEnum", "select"],
    ["thinking_budget_tokens", "ZodNumber", "number"],
    ["thinking.enabled", "ZodBoolean", "toggle"],
    ["response_format.kind", "ZodEnum", "select"],
    ["tool_choice", "union", "select"],
    ["parallel_tool_calls", "ZodBoolean", "toggle"],
    ["seed", "ZodNumber", "number"],
    ["logit_bias.*", "ZodNumber", "map"],
    ["drop_params", "ZodString[]", "multiselect"],
    ["allowed_openai_params", "ZodString[]", "multiselect"],
  ];
  return entries.map(([suffix, type, ui]) =>
    row(`llm.model_chain.*[].overrides.${suffix}`, GLOBAL_ONLY, undefined, {
      ...meta,
      t: type,
      ui,
    }),
  );
}

// ---------------------------------------------------------------------------
// The permanent inventory
// ---------------------------------------------------------------------------

export const CONFIG_FIELD_INVENTORY: readonly ConfigFieldSpec[] = [
  ...reviewApiRows(),
  // ------------------------------------------------------- server (bootstrap)
  g("server.port", {
    t: "ZodNumber",
    d: 8080,
    own: "bootstrap",
    res: "node-serve",
    con: "packages/server/src/node-serve.ts",
    wir: true,
    ui: "number",
  }),
  g("server.hostname", {
    t: "ZodString",
    d: "0.0.0.0",
    own: "bootstrap",
    res: "node-serve",
    con: "packages/server/src/node-serve.ts",
    wir: true,
    ui: "text",
  }),
  g("server.trust_proxy", {
    t: "union",
    d: false,
    own: "bootstrap",
    res: "node-serve",
    con: "packages/server/src/node-serve.ts",
    wir: true,
    ui: "select",
  }),
  g("server.base_url", {
    t: "ZodString",
    own: "bootstrap",
    con: "packages/server/src/bootstrap.ts webhook URL composition",
    wir: true,
    ui: "text",
  }),
  g("server.path_prefix", {
    t: "ZodString",
    own: "bootstrap",
    res: "node-serve",
    con: "packages/server/src/node-serve.ts",
    wir: true,
    ui: "text",
  }),
  g("server.auth.api_key_env", {
    t: "ZodString",
    own: "bootstrap",
    res: "resolveAuthConfig",
    con: "packages/server/src/bootstrap.ts:resolveAuthConfig",
    wir: true,
    ui: "secret-ref",
  }),
  g("server.auth.api_key", {
    t: "ZodString",
    own: "bootstrap",
    res: "resolveAuthConfig",
    con: "packages/server/src/bootstrap.ts:resolveAuthConfig",
    wir: true,
    ui: "secret-value",
    cap: "mutually exclusive with api_key_env",
  }),
  g("server.auth.enabled", {
    t: "ZodBoolean",
    d: true,
    own: "bootstrap",
    res: "resolveAuthConfig",
    con: "packages/server/src/bootstrap.ts:resolveAuthConfig",
    wir: true,
    ui: "toggle",
  }),

  // ------------------------------------------------------- admin (bootstrap)
  g("admin.username_env", {
    t: "ZodString",
    d: "AICR_ADMIN_USERNAME",
    own: "bootstrap",
    con: "packages/server/src/admin-auth.ts",
    wir: true,
    ui: "secret-ref",
  }),
  g("admin.password_env", {
    t: "ZodString",
    d: "AICR_ADMIN_PASSWORD",
    own: "bootstrap",
    con: "packages/server/src/admin-auth.ts",
    wir: true,
    ui: "secret-ref",
  }),
  g("admin.password_hash_env", {
    t: "ZodString",
    own: "bootstrap",
    con: "packages/server/src/admin-auth.ts",
    wir: true,
    ui: "secret-ref",
  }),
  g("admin.password", {
    t: "ZodString",
    own: "bootstrap",
    con: "packages/server/src/admin-auth.ts",
    wir: true,
    ui: "secret-value",
    cap: "mutually exclusive with password_env",
  }),
  g("admin.password_hash", {
    t: "ZodString",
    own: "bootstrap",
    con: "packages/server/src/admin-auth.ts",
    wir: true,
    ui: "secret-value",
    cap: "sha256:<hex>; mutually exclusive with password_hash_env",
  }),
  g("admin.session_ttl_seconds", {
    t: "ZodNumber",
    d: 86400,
    own: "bootstrap",
    con: "packages/server/src/admin-auth.ts",
    wir: true,
    ui: "number",
  }),

  // ------------------------------------------- config_sources (bootstrap, P4/P5)
  g("config_sources.database.enabled", {
    t: "ZodBoolean",
    d: false,
    own: "bootstrap",
    con: "packages/server/src/bootstrap.ts runtime config manager",
    wir: true,
    ui: "toggle",
  }),
  g("config_sources.secret_refs[].env", {
    t: "ZodString",
    own: "bootstrap",
    con: "packages/core/src/config-secret-policy.ts",
    wir: true,
    ui: "secret-ref",
    tid: "A06",
  }),
  g("config_sources.secret_refs[].target", {
    t: "ZodString[]",
    own: "bootstrap",
    con: "packages/core/src/config-secret-policy.ts",
    wir: true,
    ui: "ordered-list",
    tid: "A06",
  }),
  g("config_sources.secret_refs[].destinations.*", {
    t: "ZodUnknown",
    own: "bootstrap",
    con: "packages/core/src/config-secret-policy.ts",
    wir: true,
    ui: "map",
    tid: "A06",
  }),
  g("config_sources.database.backend", {
    t: "ZodEnum",
    d: "storage",
    own: "bootstrap",
    cap: "storage=sqlite/postgres store, redis shares storage.cache.redis",
    con: "packages/server/src/bootstrap.ts runtime config manager",
    wir: true,
    ui: "select",
  }),
  g("config_sources.database.namespace", {
    t: "ZodString",
    d: "default",
    own: "bootstrap",
    con: "packages/server/src/runtime-config.ts",
    wir: true,
    ui: "text",
  }),
  g("config_sources.runtime.refresh_interval_seconds", {
    t: "ZodNumber",
    d: 5,
    own: "bootstrap",
    con: "packages/server/src/runtime-config.ts background refresh",
    wir: true,
    ui: "number",
  }),

  // ------------------------------------------------------- storage (bootstrap)
  g("storage.database.kind", {
    t: "ZodEnum",
    d: "sqlite",
    own: "bootstrap",
    cap: "postgres requires the P2 store service",
    con: "packages/server/src/bootstrap.ts store wiring",
    wir: true,
    st: "sqlite/postgres both wired by the P2 store service",
    ui: "select",
  }),
  g("storage.database.sqlite.path", {
    t: "ZodString",
    d: "/app/data/aicr.sqlite",
    own: "bootstrap",
    con: "packages/store/src/database.ts",
    wir: true,
    ui: "text",
  }),
  g("storage.database.migrate", {
    t: "ZodEnum",
    d: "auto",
    own: "bootstrap",
    con: "packages/core/src/config-store-factory.ts + packages/cli/src/migrate.ts",
    wir: true,
    st: "auto/verify startup gate (M19)",
    ui: "select",
  }),
  g("storage.database.postgres.url_env", {
    t: "ZodString",
    own: "bootstrap",
    con: "packages/core/src/config-store-factory.ts + packages/store pg backend",
    wir: true,
    st: "wired by the P2 PostgreSQL store",
    ui: "secret-ref",
  }),
  g("storage.cache.kind", {
    t: "ZodEnum",
    d: "memory",
    own: "bootstrap",
    con: "packages/server/src/bootstrap.ts catalog cache",
    wir: true,
    ui: "select",
  }),
  g("storage.cache.redis.url_env", {
    t: "ZodString",
    own: "bootstrap",
    con: "packages/server/src/bootstrap.ts redis wiring",
    wir: true,
    ui: "secret-ref",
  }),
  g("storage.cache.ttl_seconds", {
    t: "ZodNumber",
    own: "bootstrap",
    wir: false,
    st: "schema-only; no consumer reads the cache TTL",
    ui: "number",
  }),
  g("storage.object.kind", {
    t: "ZodEnum",
    d: "filesystem",
    own: "bootstrap",
    wir: false,
    st: "schema-only; object storage is not wired",
    ui: "select",
  }),
  g("storage.object.filesystem.root", {
    t: "ZodString",
    d: "/app/data/objects",
    own: "bootstrap",
    wir: false,
    st: "schema-only; object storage is not wired",
    ui: "text",
  }),
  g("storage.object.s3.endpoint_url_env", {
    t: "ZodString",
    own: "bootstrap",
    wir: false,
    st: "schema-only; object storage is not wired",
    ui: "secret-ref",
  }),
  g("storage.object.s3.bucket", {
    t: "ZodString",
    own: "bootstrap",
    wir: false,
    st: "schema-only; object storage is not wired",
    ui: "text",
  }),
  g("storage.object.s3.region_env", {
    t: "ZodString",
    own: "bootstrap",
    wir: false,
    st: "schema-only; object storage is not wired",
    ui: "secret-ref",
  }),
  g("storage.object.s3.access_key_id_env", {
    t: "ZodString",
    own: "bootstrap",
    wir: false,
    st: "schema-only; object storage is not wired",
    ui: "secret-ref",
  }),
  g("storage.object.s3.secret_access_key_env", {
    t: "ZodString",
    own: "bootstrap",
    wir: false,
    st: "schema-only; object storage is not wired",
    ui: "secret-ref",
  }),
  g("storage.object.s3.force_path_style", {
    t: "ZodBoolean",
    own: "bootstrap",
    wir: false,
    st: "schema-only; object storage is not wired",
    ui: "toggle",
  }),
  g("storage.retention.deleted_project_grace_days", {
    t: "ZodNumber",
    d: 30,
    own: "bootstrap",
    con: "packages/store/src retention sweep",
    wir: true,
    ui: "number",
  }),
  ...(["recent_runs", "events", "queue"] as const).flatMap((section) => [
    g(`storage.retention.${section}.max_count`, {
      t: "ZodNumber",
      d: section === "queue" ? 1000 : 2000,
      own: "business",
      con: "packages/server/src/history-maintenance.ts",
      wir: true,
      ui: "number",
    }),
    g(`storage.retention.${section}.max_age_months`, {
      t: "ZodNumber",
      d: 6,
      own: "business",
      con: "packages/core/src/history-retention.ts",
      wir: true,
      ui: "number",
    }),
  ]),

  g("observability.review_metrics.query_plan_sample_rate", {
    t: "ZodNumber", own: "business", wir: true,
    con: "packages/server/src/review-orchestrator.ts", ui: "number",
    cap: "Defaults to 0 at runtime, which disables diagnostics.",
  }),
  g("observability.review_metrics.retention_days", {
    t: "ZodNumber", own: "business", wir: true,
    con: "packages/server/src/bootstrap.ts", ui: "number",
    cap: "Defaults to 30 days at runtime. Enter a whole number from 1 to 365.",
  }),

  ...([
    ["cache_scan_interval_seconds", "ZodNumber", "number", "Default 3600 seconds. Valid range 60–3600."],
    ["routing_window_hours", "ZodNumber", "number", "Default 24 hours. Valid range 1–168."],
    ["prometheus.enabled", "ZodBoolean", "toggle", "Adds shared business metrics to the scrape endpoints."],
    ["prometheus.families", "ZodEnum[]", "multiselect", "Defaults to both metric families."],
    ["prometheus.workspace_labels", "ZodBoolean", "toggle", "Send workspace labels only on the authenticated scrape."],
    ["prometheus.workspace_allowlist", "ZodString[]", "multiselect", "Up to 16 exact workspace IDs."],
    ["otlp.enabled", "ZodBoolean", "toggle", "Disabled if omitted."],
    ["otlp.protocol", "ZodEnum", "select", "Default http/protobuf."],
    ["otlp.endpoint", "ZodString", "text", "Full HTTPS /v1/metrics destination, or HTTP on loopback."],
    ["otlp.headers.*.env", "ZodString", "secret-ref", "Deployment grants authorize the exact endpoint."],
    ["otlp.headers.*.value", "ZodString", "secret-value", "A sealable credential for the bound endpoint."],
    ["otlp.headers.*.bound_endpoint", "ZodString", "text", "Required for a literal credential; enter the exact full destination."],
    ["otlp.families", "ZodEnum[]", "multiselect", "Defaults to both metric families."],
    ["otlp.interval_seconds", "ZodNumber", "number", "Default 60 seconds. Valid range 15–3600."],
    ["otlp.timeout_seconds", "ZodNumber", "number", "Default 10 seconds. Valid range 1–30."],
    ["otlp.workspace_allowlist", "ZodString[]", "multiselect", "Up to 16 exact workspace IDs."],
  ] as const).map(([name, t, ui, cap]) => g(`observability.review_metrics.${name}`, {
    t, ui, cap, own: "business", wir: true, con: "packages/server/src/review-metrics-runtime.ts",
  })),

  // ------------------------------------------------------- search (tgrep index)
  g("search.tgrep.enabled", {
    t: "ZodBoolean",
    d: true,
    own: "bootstrap",
    con: "packages/server/src/tgrep-index.ts",
    wir: true,
    ui: "toggle",
  }),
  g("search.tgrep.incremental", {
    t: "ZodBoolean",
    own: "bootstrap",
    d: true,
    cap: "Requires isolated Linux tgrep; unavailable hosts use full builds.",
    con: "packages/server/src/tgrep-index.ts",
    wir: true,
    ui: "toggle",
  }),
  g("search.tgrep.data_dir", {
    t: "ZodString",
    own: "bootstrap",
    cap: "defaults to <instanceRoot>/.tgrep-cache",
    con: "packages/server/src/tgrep-index.ts",
    wir: true,
    ui: "text",
  }),
  g("search.tgrep.index_ttl_seconds", {
    t: "ZodNumber",
    d: 86400,
    own: "bootstrap",
    con: "packages/server/src/tgrep-index.ts",
    wir: true,
    ui: "number",
  }),
  g("search.tgrep.cleanup_after_days", {
    t: "ZodNumber",
    d: 7,
    own: "bootstrap",
    con: "packages/server/src/tgrep-index.ts",
    wir: true,
    ui: "number",
  }),
  g("search.tgrep.build_timeout_seconds", {
    t: "ZodNumber",
    d: 600,
    own: "bootstrap",
    con: "packages/server/src/tgrep-index.ts",
    wir: true,
    ui: "number",
  }),

  // ------------------------------------------------------- llm providers (entity)
  g("llm.providers[].id", {
    t: "ZodString",
    own: "entity",
    ent: "provider",
    res: "resolveModelSpecFromChain",
    con: "packages/server/src/bootstrap.ts provider lookup",
    wir: true,
    ui: "text",
    tid: "C01",
  }),
  g("llm.providers[].kind", {
    t: "ZodEnum",
    own: "entity",
    ent: "provider",
    cap: "direct LLM supports OpenAI-compatible, Ollama, Azure OpenAI, Anthropic, Google AI Studio, Vertex Gemini, Bedrock, and catalogued GitHub Copilot chat models",
    con: "packages/llm/src/index.ts:createChatClientFromModelSpec",
    wir: true,
    ui: "select",
  }),
  g("llm.providers[].base_url", {
    t: "ZodString",
    own: "entity",
    ent: "provider",
    con: "packages/server/src/bootstrap.ts:resolveModelProviderFields",
    wir: true,
    ui: "text",
  }),
  g("llm.providers[].api_key_env", {
    t: "ZodString",
    own: "entity",
    ent: "provider",
    con: "packages/server/src/bootstrap.ts:resolveModelProviderFields",
    wir: true,
    ui: "secret-ref",
  }),
  g("llm.providers[].api_key", {
    t: "ZodString",
    own: "entity",
    ent: "provider",
    con: "packages/server/src/bootstrap.ts:resolveModelProviderFields",
    wir: true,
    ui: "secret-value",
    cap: "mutually exclusive with api_key_env",
  }),
  g("llm.providers[].api_version", {
    t: "ZodString",
    own: "entity",
    ent: "provider",
    cap: "azure_openai only",
    con: "packages/server/src/bootstrap.ts:resolveModelProviderFields",
    wir: true,
    ui: "text",
  }),
  g("llm.providers[].catalog_provider", {
    t: "ZodString",
    own: "entity",
    ent: "provider",
    con: "packages/server/src/bootstrap.ts providerHints",
    wir: true,
    ui: "text",
  }),
  g("llm.providers[].catalog_id", {
    t: "ZodString",
    own: "entity",
    ent: "provider",
    con: "packages/server/src/bootstrap.ts providerHints",
    wir: true,
    ui: "text",
  }),
  g("llm.providers[].copilot_auth_file", {
    t: "ZodString",
    own: "entity",
    ent: "provider",
    cap: "GitHub Copilot host credential file shared with Pi",
    con: "packages/server/src/bootstrap.ts:resolveModelProviderFields",
    wir: true,
    ui: "text",
  }),
  g("llm.providers[].organization", {
    t: "ZodUnknown",
    own: "entity",
    ent: "provider",
    ss: "passthrough",
    con: "packages/server/src/bootstrap.ts:resolveModelProviderFields",
    wir: true,
    ui: "text",
  }),
  g("llm.providers[].extra_headers", {
    t: "ZodUnknown",
    own: "entity",
    ent: "provider",
    ss: "passthrough",
    con: "packages/server/src/bootstrap.ts:resolveModelProviderFields",
    wir: true,
    ui: "map",
  }),
  g("llm.providers[].extra_body", {
    t: "ZodUnknown",
    own: "entity",
    ent: "provider",
    ss: "passthrough",
    con: "packages/server/src/bootstrap.ts:resolveModelProviderFields",
    wir: true,
    ui: "map",
  }),
  g("llm.providers[].extra_params", {
    t: "ZodUnknown",
    own: "entity",
    ent: "provider",
    ss: "passthrough",
    cap: "terminal depth varies by agent adapter (zoo reads temperature/top_p only)",
    con: "packages/server/src/bootstrap.ts:resolveModelProviderFields",
    wir: true,
    ui: "map",
  }),
  g("llm.providers[].http_proxy", {
    t: "ZodUnknown",
    own: "entity",
    ent: "provider",
    ss: "passthrough",
    con: "packages/server/src/bootstrap.ts:resolveModelProviderFields",
    wir: true,
    ui: "text",
  }),
  g("llm.providers[].timeout_ms", {
    t: "ZodUnknown",
    own: "entity",
    ent: "provider",
    ss: "passthrough",
    con: "packages/server/src/bootstrap.ts:resolveModelProviderFields",
    wir: true,
    ui: "number",
  }),
  g("llm.providers[].max_retries", {
    t: "ZodUnknown",
    own: "entity",
    ent: "provider",
    ss: "passthrough",
    con: "packages/server/src/bootstrap.ts:resolveModelProviderFields",
    wir: true,
    ui: "number",
  }),
  g("llm.providers[].vertex_project", {
    t: "ZodUnknown",
    own: "entity",
    ent: "provider",
    ss: "passthrough",
    cap: "vertex_ai only",
    con: "packages/server/src/bootstrap.ts:resolveModelProviderFields",
    wir: true,
    ui: "text",
  }),
  g("llm.providers[].vertex_location", {
    t: "ZodUnknown",
    own: "entity",
    ent: "provider",
    ss: "passthrough",
    cap: "vertex_ai only",
    con: "packages/server/src/bootstrap.ts:resolveModelProviderFields",
    wir: true,
    ui: "text",
  }),
  ...providerCatalogFieldRows(),
  g("llm.providers[].aws_access_key_env", {
    t: "ZodUnknown",
    own: "entity",
    ent: "provider",
    ss: "passthrough",
    cap: "bedrock only",
    con: "packages/server/src/bootstrap.ts:resolveModelProviderFields",
    wir: true,
    ui: "secret-ref",
  }),
  g("llm.providers[].aws_secret_key_env", {
    t: "ZodUnknown",
    own: "entity",
    ent: "provider",
    ss: "passthrough",
    cap: "bedrock only",
    con: "packages/server/src/bootstrap.ts:resolveModelProviderFields",
    wir: true,
    ui: "secret-ref",
  }),
  g("llm.providers[].aws_session_token_env", {
    t: "ZodUnknown",
    own: "entity",
    ent: "provider",
    ss: "passthrough",
    cap: "bedrock only",
    con: "packages/server/src/bootstrap.ts:resolveModelProviderFields",
    wir: true,
    ui: "secret-ref",
  }),
  g("llm.providers[].aws_access_key", {
    t: "ZodUnknown",
    own: "entity",
    ent: "provider",
    ss: "passthrough",
    cap: "bedrock only; mutually exclusive with aws_access_key_env",
    con: "packages/server/src/bootstrap.ts:resolveModelProviderFields",
    wir: true,
    ui: "secret-value",
  }),
  g("llm.providers[].aws_secret_key", {
    t: "ZodUnknown",
    own: "entity",
    ent: "provider",
    ss: "passthrough",
    cap: "bedrock only; mutually exclusive with aws_secret_key_env",
    con: "packages/server/src/bootstrap.ts:resolveModelProviderFields",
    wir: true,
    ui: "secret-value",
  }),
  g("llm.providers[].aws_session_token", {
    t: "ZodUnknown",
    own: "entity",
    ent: "provider",
    ss: "passthrough",
    cap: "bedrock only; mutually exclusive with aws_session_token_env",
    con: "packages/server/src/bootstrap.ts:resolveModelProviderFields",
    wir: true,
    ui: "secret-value",
  }),
  g("llm.providers[].google_application_credentials", {
    t: "ZodUnknown",
    own: "entity",
    ent: "provider",
    ss: "passthrough",
    cap: "vertex_ai only; mutually exclusive with google_application_credentials_env",
    con: "packages/server/src/bootstrap.ts:resolveModelProviderFields",
    wir: true,
    ui: "secret-value",
  }),
  g("llm.providers[].aws_profile", {
    t: "ZodUnknown",
    own: "entity",
    ent: "provider",
    ss: "passthrough",
    cap: "bedrock only",
    con: "packages/server/src/bootstrap.ts:resolveModelProviderFields",
    wir: true,
    ui: "text",
  }),
  g("llm.providers[].anthropic_version", {
    t: "ZodUnknown",
    own: "entity",
    ent: "provider",
    ss: "passthrough",
    cap: "anthropic only",
    con: "packages/server/src/bootstrap.ts:resolveModelProviderFields",
    wir: true,
    ui: "text",
  }),
  g("llm.providers[].anthropic_beta", {
    t: "ZodUnknown",
    own: "entity",
    ent: "provider",
    ss: "passthrough",
    cap: "anthropic only",
    con: "packages/server/src/bootstrap.ts:resolveModelProviderFields",
    wir: true,
    ui: "text",
  }),
  g("llm.providers[].cache_control", {
    t: "ZodUnknown",
    own: "entity",
    ent: "provider",
    ss: "passthrough",
    cap: "anthropic prompt caching",
    con: "packages/server/src/bootstrap.ts:resolveModelProviderFields",
    wir: true,
    ui: "map",
  }),
  g("llm.providers[].reasoning_effort", {
    t: "ZodUnknown",
    own: "entity",
    ent: "provider",
    ss: "passthrough",
    con: "packages/server/src/bootstrap.ts:resolveModelProviderFields",
    wir: true,
    ui: "select",
  }),
  g("llm.providers[].thinking_level", {
    t: "ZodUnknown",
    own: "entity",
    ent: "provider",
    ss: "passthrough",
    con: "packages/server/src/bootstrap.ts:resolveModelProviderFields",
    wir: true,
    ui: "select",
  }),
  g("llm.providers[].thinking_budget_tokens", {
    t: "ZodUnknown",
    own: "entity",
    ent: "provider",
    ss: "passthrough",
    con: "packages/server/src/bootstrap.ts:resolveModelProviderFields",
    wir: true,
    ui: "number",
  }),
  g("llm.providers[].thinking", {
    t: "ZodUnknown",
    own: "entity",
    ent: "provider",
    ss: "passthrough",
    con: "packages/server/src/bootstrap.ts:readThinking",
    wir: true,
    ui: "map",
  }),
  g("llm.providers[].response_format", {
    t: "ZodUnknown",
    own: "entity",
    ent: "provider",
    ss: "passthrough",
    con: "packages/server/src/bootstrap.ts:readResponseFormat",
    wir: true,
    ui: "map",
  }),
  g("llm.providers[].tool_choice", {
    t: "ZodUnknown",
    own: "entity",
    ent: "provider",
    ss: "passthrough",
    con: "packages/server/src/bootstrap.ts:readToolChoice",
    wir: true,
    ui: "select",
  }),
  g("llm.providers[].parallel_tool_calls", {
    t: "ZodUnknown",
    own: "entity",
    ent: "provider",
    ss: "passthrough",
    con: "packages/server/src/bootstrap.ts:resolveModelProviderFields",
    wir: true,
    ui: "toggle",
  }),
  g("llm.providers[].seed", {
    t: "ZodUnknown",
    own: "entity",
    ent: "provider",
    ss: "passthrough",
    con: "packages/server/src/bootstrap.ts:resolveModelProviderFields",
    wir: true,
    ui: "number",
  }),
  g("llm.providers[].logit_bias", {
    t: "ZodUnknown",
    own: "entity",
    ent: "provider",
    ss: "passthrough",
    con: "packages/server/src/bootstrap.ts:resolveModelProviderFields",
    wir: true,
    ui: "map",
  }),
  g("llm.providers[].drop_params", {
    t: "ZodUnknown",
    own: "entity",
    ent: "provider",
    ss: "passthrough",
    con: "packages/server/src/bootstrap.ts:resolveModelProviderFields",
    wir: true,
    ui: "multiselect",
  }),
  g("llm.providers[].allowed_openai_params", {
    t: "ZodUnknown",
    own: "entity",
    ent: "provider",
    ss: "passthrough",
    con: "packages/server/src/bootstrap.ts:resolveModelProviderFields",
    wir: true,
    ui: "multiselect",
  }),

  // ------------------------------------------------------- llm model groups (entity)
  g("llm.model_chain.*[].provider", {
    t: "ZodString",
    own: "entity",
    ent: "model_group",
    res: "resolveModelSpecFromChain",
    con: "packages/server/src/bootstrap.ts:resolveModelSpecFromChain",
    wir: true,
    ui: "select",
  }),
  g("llm.model_chain.*[].model", {
    t: "ZodString",
    own: "entity",
    ent: "model_group",
    res: "resolveModelSpecFromChain",
    con: "packages/server/src/bootstrap.ts:resolveModelSpecFromChain",
    wir: true,
    ui: "text",
  }),
  g("llm.model_chain.*[].role", {
    t: "ZodEnum",
    own: "entity",
    ent: "model_group",
    res: "resolveSummarizeModelFromChain",
    con: "packages/server/src/bootstrap.ts:resolveSummarizeModelFromChain",
    wir: true,
    ui: "select",
  }),
  ...modelChainOverrideRows(),

  // ------------------------------------------------------- llm globals
  g("llm.default_model_chain", {
    t: "ZodString",
    d: "default",
    own: "business",
    res: "resolveModelChainNames",
    con: "packages/server/src/bootstrap.ts:resolveModelChainNames",
    wir: true,
    ui: "select",
  }),
  g("llm.triage_model_chain", {
    t: "ZodString",
    own: "business",
    res: "resolveModelChainNames",
    con: "packages/server/src/bootstrap.ts:resolveIssueTriageModelSpecFromConfig",
    wir: true,
    ui: "select",
  }),
  g("llm.author_resolution_model_chain", {
    t: "ZodString",
    own: "business",
    res: "resolveAuthorModelChainName",
    con: "packages/server/src/bootstrap.ts:resolveAuthorModelChainName",
    wir: true,
    ui: "select",
  }),
  g("llm.retry.max_attempts", {
    t: "ZodNumber",
    own: "business",
    res: "toGatewayRetry",
    con: "packages/server/src/bootstrap.ts:toGatewayRetry",
    wir: true,
    ui: "number",
  }),
  g("llm.retry.respect_retry_after", {
    t: "ZodBoolean",
    own: "business",
    res: "toGatewayRetry",
    con: "packages/server/src/bootstrap.ts:toGatewayRetry",
    wir: true,
    ui: "toggle",
  }),
  g("llm.retry.backoff.kind", {
    t: "ZodEnum",
    own: "business",
    res: "toGatewayRetry",
    con: "packages/server/src/bootstrap.ts:toGatewayRetry",
    wir: true,
    ui: "select",
  }),
  g("llm.retry.backoff.base_ms", {
    t: "ZodNumber",
    own: "business",
    res: "toGatewayRetry",
    con: "packages/server/src/bootstrap.ts:toGatewayRetry",
    wir: true,
    ui: "number",
  }),
  g("llm.retry.backoff.max_ms", {
    t: "ZodNumber",
    own: "business",
    res: "toGatewayRetry",
    con: "packages/server/src/bootstrap.ts:toGatewayRetry",
    wir: true,
    ui: "number",
  }),
  g("llm.retry.backoff.jitter", {
    t: "ZodBoolean",
    own: "business",
    res: "toGatewayRetry",
    con: "packages/server/src/bootstrap.ts:toGatewayRetry",
    wir: true,
    ui: "toggle",
  }),
  g("llm.retry.give_up_after_seconds", {
    t: "ZodNumber",
    own: "business",
    res: "toGatewayRetry",
    con: "packages/server/src/bootstrap.ts:toGatewayRetry",
    wir: true,
    ui: "number",
  }),
  g("llm.per_provider_overrides.*.max_attempts", {
    t: "ZodNumber",
    own: "business",
    res: "toGatewayPerProviderOverrides",
    con: "packages/server/src/bootstrap.ts:toGatewayPerProviderOverrides",
    wir: true,
    ui: "number",
  }),
  g("llm.per_provider_overrides.*.give_up_after_seconds", {
    t: "ZodNumber",
    own: "business",
    res: "toGatewayPerProviderOverrides",
    con: "packages/server/src/bootstrap.ts:toGatewayPerProviderOverrides",
    wir: true,
    ui: "number",
  }),
  g("llm.budget.per_run_usd", {
    t: "ZodNumber",
    own: "business",
    res: "toGatewayBudget",
    con: "packages/server/src/bootstrap.ts:toGatewayBudget",
    wir: true,
    ui: "number",
  }),
  g("llm.budget.per_repo_daily_usd", {
    t: "ZodNumber",
    own: "business",
    res: "toGatewayBudget",
    con: "packages/server/src/bootstrap.ts:toGatewayBudget",
    wir: true,
    ui: "number",
  }),

  // ------------------------------------------------------- llm model catalog
  g("llm.model_catalog.enabled", {
    t: "ZodBoolean",
    d: false,
    own: "business",
    con: "packages/server/src/model-catalog-service.ts",
    wir: true,
    ui: "toggle",
  }),
  g("llm.model_catalog.source_url", {
    t: "ZodString",
    d: "https://models.dev/api.json",
    own: "business",
    con: "packages/server/src/model-catalog-service.ts",
    wir: true,
    ui: "text",
  }),
  g("llm.model_catalog.refresh_interval_hours", {
    t: "ZodNumber",
    d: 24,
    own: "business",
    con: "packages/server/src/model-catalog-service.ts",
    wir: true,
    ui: "number",
  }),
  g("llm.model_catalog.fetch_timeout_ms", {
    t: "ZodNumber",
    d: 10000,
    own: "business",
    con: "packages/server/src/model-catalog-service.ts",
    wir: true,
    ui: "number",
  }),
  g("llm.model_catalog.offline", {
    t: "ZodBoolean",
    d: false,
    own: "business",
    con: "packages/server/src/model-catalog-service.ts",
    wir: true,
    ui: "toggle",
  }),
  g("llm.model_catalog.apply_to_model_spec", {
    t: "ZodBoolean",
    d: true,
    own: "business",
    res: "buildGatewayModelPricing",
    con: "packages/server/src/bootstrap.ts:buildGatewayModelPricing",
    wir: true,
    ui: "toggle",
  }),
  g("llm.model_catalog.cache.backend", {
    t: "ZodEnum",
    d: "sqlite",
    own: "business",
    con: "packages/server/src/model-catalog-service.ts",
    wir: true,
    ui: "select",
  }),
  ...modelCatalogOverrideRows(),

  // ------------------------------------------------------- triggers (entity)
  g("triggers[].name", {
    t: "ZodString",
    own: "entity",
    ent: "trigger",
    con: "packages/server/src/bootstrap.ts triggerByName",
    wir: true,
    ui: "text",
  }),
  g("triggers[].kind", {
    t: "ZodEnum",
    own: "entity",
    ent: "trigger",
    cap: "scheduled/manual kinds have no resolver; accepted but inert",
    con: "packages/server/src/bootstrap.ts trigger resolvers",
    wir: true,
    st: "scheduled and manual kinds are schema-only until a trusted envelope exists",
    ui: "select",
  }),
  g("triggers[].enabled", {
    t: "ZodBoolean",
    own: "entity",
    ent: "trigger",
    con: "packages/server/src/bootstrap.ts:triggerAdmitsNewWork",
    wir: true,
    ui: "toggle",
    tid: "W12",
  }),
  g("triggers[].watch_path", {
    t: "ZodString[]",
    own: "entity",
    ent: "trigger",
    cap: "wired for p4/svn only; unread on gitea/forgejo/github/gitlab",
    con: "packages/server/src/bootstrap.ts:resolveP4TriggerConfig",
    wir: true,
    ui: "multiselect",
  }),
  g("triggers[].include_cr_file", {
    t: "ZodString[]",
    own: "entity",
    ent: "trigger",
    cap: "wired for p4/svn only; unread on git kinds",
    con: "packages/server/src/bootstrap.ts:resolveP4TriggerConfig",
    wir: true,
    ui: "multiselect",
  }),
  g("triggers[].exclude_cr_file", {
    t: "ZodString[]",
    own: "entity",
    ent: "trigger",
    cap: "wired for p4/svn only; unread on git kinds",
    con: "packages/server/src/bootstrap.ts:resolveP4TriggerConfig",
    wir: true,
    ui: "multiselect",
  }),
  g("triggers[].commit_url_template", {
    t: "ZodString",
    own: "entity",
    ent: "trigger",
    con: "packages/server/src/bootstrap.ts channel template fallback",
    wir: true,
    ui: "path-template",
  }),
  g("triggers[].revision_url_template", {
    t: "ZodString",
    own: "entity",
    ent: "trigger",
    con: "packages/server/src/bootstrap.ts channel template fallback",
    wir: true,
    ui: "path-template",
  }),
  g("triggers[].change_url_template", {
    t: "ZodString",
    own: "entity",
    ent: "trigger",
    con: "packages/server/src/bootstrap.ts channel template fallback",
    wir: true,
    ui: "path-template",
  }),
  ...(["mode", "model_chain", "daily_budget_usd", "global_daily_budget_usd"] as const).map(field =>
    g(`triggers[].review_feedback.analysis.${field}`, {
      t: field === "mode" ? "ZodEnum" : field === "model_chain" ? "ZodString" : "ZodNumber",
      own: "entity", ent: "trigger", cap: "github, gitea, forgejo or gitlab with a static workspace",
      con: "packages/server/src/feedback-analysis.ts", wir: true,
      ui: field === "mode" ? "select" : field === "model_chain" ? "text" : "number",
    })),
  g("triggers[].review_feedback.enabled", {
    t: "ZodBoolean",
    own: "entity",
    ent: "trigger",
    cap: "github, gitea, forgejo or gitlab with a static workspace",
    con: "packages/server/src/review-feedback.ts:bindReviewFeedback",
    wir: true,
    ui: "toggle",
  }),
  g("triggers[].review_feedback.repository_id", {
    t: "ZodString",
    own: "entity",
    ent: "trigger",
    cap: "github, gitea, forgejo or gitlab with a static workspace",
    con: "packages/server/src/review-feedback.ts:bindReviewFeedback",
    wir: true,
    ui: "text",
  }),
  g("triggers[].review_feedback.bot_id", {
    t: "ZodString",
    own: "entity",
    ent: "trigger",
    cap: "github, gitea, forgejo or gitlab with a static workspace",
    con: "packages/server/src/review-feedback.ts:bindReviewFeedback",
    wir: true,
    ui: "text",
  }),
  g("triggers[].review_feedback.bot_login", {
    t: "ZodString",
    own: "entity",
    ent: "trigger",
    cap: "github, gitea, forgejo or gitlab with a static workspace",
    con: "packages/server/src/review-feedback.ts:bindReviewFeedback",
    wir: true,
    ui: "text",
  }),
  g("triggers[].review_feedback.allowed_user_ids", {
    t: "ZodString[]",
    d: [],
    own: "entity",
    ent: "trigger",
    cap: "github, gitea, forgejo or gitlab with a static workspace",
    con: "packages/server/src/review-feedback.ts:bindReviewFeedback",
    wir: true,
    ui: "multiselect",
  }),
  g("triggers[].app.app_id", {
    t: "union",
    own: "entity",
    ent: "trigger",
    cap: "github only",
    con: "packages/server/src/github-app-token.ts:resolveGithubAppTriggerAuth",
    wir: true,
    ui: "text",
  }),
  g("triggers[].app.client_id", {
    t: "ZodString",
    own: "entity",
    ent: "trigger",
    cap: "github only",
    con: "packages/server/src/github-app-token.ts:resolveGithubAppTriggerAuth",
    wir: true,
    ui: "text",
  }),
  g("triggers[].app.private_key_env", {
    t: "ZodString",
    own: "entity",
    ent: "trigger",
    cap: "github only; mutually exclusive with private_key_path/private_key",
    con: "packages/server/src/github-app-token.ts:resolveGithubAppTriggerAuth",
    wir: true,
    ui: "secret-ref",
  }),
  g("triggers[].app.private_key", {
    t: "ZodString",
    own: "entity",
    ent: "trigger",
    cap: "github only; mutually exclusive with private_key_env/private_key_path",
    con: "packages/server/src/github-app-token.ts:resolveGithubAppTriggerAuth",
    wir: true,
    ui: "secret-value",
  }),
  g("triggers[].app.private_key_path", {
    t: "ZodString",
    own: "entity",
    ent: "trigger",
    cap: "github only; mutually exclusive with private_key_env",
    con: "packages/server/src/github-app-token.ts:resolveGithubAppTriggerAuth",
    wir: true,
    ui: "text",
  }),
  g("triggers[].app.installation_id", {
    t: "union",
    own: "entity",
    ent: "trigger",
    cap: "github only",
    con: "packages/server/src/github-app-token.ts:resolveGithubAppTriggerAuth",
    wir: true,
    ui: "text",
  }),
  g("triggers[].token_env", {
    t: "ZodUnknown",
    own: "entity",
    ent: "trigger",
    ss: "passthrough",
    cap: "git kinds outbound auth; mutually exclusive with app",
    con: "packages/server/src/bootstrap.ts:buildWebhookConfigFromTrigger",
    wir: true,
    ui: "secret-ref",
  }),
  g("triggers[].token", {
    t: "ZodString",
    own: "entity",
    ent: "trigger",
    cap: "git kinds outbound auth; mutually exclusive with token_env and app",
    con: "packages/server/src/bootstrap.ts:buildWebhookConfigFromTrigger",
    wir: true,
    ui: "secret-value",
  }),
  g("triggers[].webhook_secret_env", {
    t: "ZodUnknown",
    own: "entity",
    ent: "trigger",
    ss: "passthrough",
    cap: "git kinds inbound signature",
    con: "packages/server/src/webhook-common.ts:verifyWebhookSignature",
    wir: true,
    ui: "secret-ref",
  }),
  g("triggers[].webhook_secret", {
    t: "ZodString",
    own: "entity",
    ent: "trigger",
    cap: "git kinds inbound signature; mutually exclusive with webhook_secret_env",
    con: "packages/server/src/webhook-common.ts:verifyWebhookSignature",
    wir: true,
    ui: "secret-value",
  }),
  g("triggers[].base_url", {
    t: "ZodUnknown",
    own: "entity",
    ent: "trigger",
    ss: "passthrough",
    con: "packages/server/src/bootstrap.ts:buildWebhookConfigFromTrigger",
    wir: true,
    ui: "text",
  }),
  g("triggers[].repos", {
    t: "ZodUnknown",
    own: "entity",
    ent: "trigger",
    ss: "passthrough",
    cap: "legacy exact/suffix match; never reinterpreted as glob",
    res: "withRepoMappings",
    con: "packages/server/src/bootstrap.ts:resolveRepoMappings",
    wir: true,
    ui: "ordered-list",
    tid: "W10",
  }),
  g("triggers[].port", {
    t: "ZodUnknown",
    own: "entity",
    ent: "trigger",
    ss: "passthrough",
    cap: "p4 only",
    con: "packages/server/src/bootstrap.ts:resolveP4TriggerConfig",
    wir: true,
    ui: "text",
  }),
  g("triggers[].user_env", {
    t: "ZodUnknown",
    own: "entity",
    ent: "trigger",
    ss: "passthrough",
    cap: "p4 only",
    con: "packages/server/src/bootstrap.ts:resolveP4TriggerConfig",
    wir: true,
    ui: "secret-ref",
  }),
  g("triggers[].user", {
    t: "ZodString",
    own: "entity",
    ent: "trigger",
    cap: "p4 only; mutually exclusive with user_env",
    con: "packages/server/src/bootstrap.ts:resolveP4TriggerConfig",
    wir: true,
    ui: "text",
  }),
  g("triggers[].ticket_env", {
    t: "ZodUnknown",
    own: "entity",
    ent: "trigger",
    ss: "passthrough",
    cap: "p4 only",
    con: "packages/server/src/bootstrap.ts:resolveP4TriggerConfig",
    wir: true,
    ui: "secret-ref",
  }),
  g("triggers[].ticket", {
    t: "ZodString",
    own: "entity",
    ent: "trigger",
    cap: "p4 only; mutually exclusive with ticket_env",
    con: "packages/server/src/bootstrap.ts:resolveP4TriggerConfig",
    wir: true,
    ui: "secret-value",
  }),
  g("triggers[].password_env", {
    t: "ZodUnknown",
    own: "entity",
    ent: "trigger",
    ss: "passthrough",
    cap: "p4 only",
    con: "packages/server/src/bootstrap.ts:resolveP4TriggerConfig",
    wir: true,
    ui: "secret-ref",
  }),
  g("triggers[].password", {
    t: "ZodString",
    own: "entity",
    ent: "trigger",
    cap: "p4/svn; mutually exclusive with password_env",
    con: "packages/server/src/bootstrap.ts:resolveP4TriggerConfig",
    wir: true,
    ui: "secret-value",
  }),
  g("triggers[].username", {
    t: "ZodString",
    own: "entity",
    ent: "trigger",
    cap: "svn only; mutually exclusive with username_env",
    con: "packages/server/src/bootstrap.ts svn trigger resolver",
    wir: true,
    ui: "text",
  }),
  g("triggers[].depot_path", {
    t: "ZodUnknown",
    own: "entity",
    ent: "trigger",
    ss: "passthrough",
    cap: "p4 only",
    con: "packages/server/src/bootstrap.ts:resolveP4TriggerConfig",
    wir: true,
    ui: "text",
  }),
  g("triggers[].streams", {
    t: "ZodUnknown",
    own: "entity",
    ent: "trigger",
    ss: "passthrough",
    cap: "p4 only; streams[0] must not scope every event",
    con: "packages/server/src/bootstrap.ts:resolveP4TriggerConfig",
    wir: true,
    ui: "multiselect",
  }),
  g("triggers[].workspace", {
    t: "ZodUnknown",
    own: "entity",
    ent: "trigger",
    ss: "passthrough",
    cap: "p4 service client",
    con: "packages/server/src/bootstrap.ts:resolveP4TriggerConfig",
    wir: true,
    ui: "text",
  }),
  g("triggers[].repository_url", {
    t: "ZodUnknown",
    own: "entity",
    ent: "trigger",
    ss: "passthrough",
    cap: "svn only; whitelist-bound",
    con: "packages/server/src/bootstrap.ts:resolveSvnTriggerConfig",
    wir: true,
    ui: "text",
  }),
  g("triggers[].trust_server_cert", {
    t: "ZodUnknown",
    own: "entity",
    ent: "trigger",
    ss: "passthrough",
    cap: "svn only",
    con: "packages/server/src/bootstrap.ts:createSvnVcsAdapter",
    wir: true,
    ui: "toggle",
  }),

  // ------------------------------------------------------- outputs globals
  g("outputs.template_engine", {
    t: "ZodEnum",
    d: "handlebars",
    own: "business",
    con: "packages/outputs/src template engine",
    wir: true,
    ui: "select",
  }),
  // Named template documents; the wildcard row IS the whole record value (a
  // markdown document with optional frontmatter), edited on the Templates page.
  g("outputs.templates.*", {
    t: "ZodString",
    own: "entity",
    ent: "template",
    cap: "display text, never sealed as a credential",
    con: "packages/outputs/src/template-engine.ts named template source",
    wir: true,
    ui: "document",
  }),
  g("outputs.no_problems.action", {
    t: "ZodEnum",
    own: "business",
    res: "resolveNoProblemsAction",
    con: "packages/server/src/bootstrap.ts:resolveNoProblemsAction",
    wir: true,
    ui: "select",
    tid: "R09",
  }),
  g("outputs.no_findings", {
    t: "ZodNever",
    own: "business",
    ss: "removed",
    wir: false,
    st: "removed alias; rejected by schema",
    ui: "toggle",
    tid: "B03",
  }),
  g("outputs.author_resolution.email_mappings.*", {
    t: "ZodString",
    own: "business",
    res: "buildAuthorResolutionOptions",
    con: "packages/server/src/bootstrap.ts:buildAuthorResolutionOptions",
    wir: true,
    ui: "text",
  }),
  g("outputs.author_resolution.email_blacklist", {
    t: "ZodString[]",
    own: "business",
    res: "buildAuthorResolutionOptions",
    con: "packages/server/src/bootstrap.ts:buildAuthorResolutionOptions",
    wir: true,
    ui: "multiselect",
  }),
  g("outputs.author_resolution.directory_cache_ttl_seconds", {
    t: "ZodNumber",
    own: "business",
    res: "resolveChannelDirectoryCacheTtlSeconds",
    con: "packages/outputs/src/channel-identity.ts:resolveChannelDirectoryCacheTtlSeconds",
    wir: true,
    ui: "number",
    cap: "global directory snapshot TTL; channel member_directory.cache_ttl_seconds wins; runtime default 43200 (12h); 0 disables cache; max 604800 (7d)",
  }),
  g("outputs.routes.default.match.trigger", {
    t: "ZodString",
    own: "business",
    res: "routeMatchesEvent",
    con: "packages/server/src/bootstrap.ts:routeMatchesEvent",
    wir: true,
    ui: "select",
    tid: "B02",
  }),
  g("outputs.routes.default.match.target_kind", {
    t: "ZodEnum",
    own: "business",
    cap: "alias pr normalizes to pull_request",
    res: "routeMatchesEvent",
    con: "packages/server/src/bootstrap.ts:routeMatchesEvent",
    wir: true,
    ui: "select",
    tid: "B02",
  }),
  g("outputs.routes.default.line_comments", {
    t: "ZodString[]",
    own: "business",
    cap: "empty array currently falls back; v2 makes [] an explicit disable",
    res: "resolveOutputChannelNames",
    con: "packages/server/src/bootstrap.ts:resolveOutputChannelNames",
    wir: true,
    ui: "multiselect",
    tid: "R05",
  }),
  g("outputs.routes.default.summary", {
    t: "ZodString[]",
    own: "business",
    res: "resolveOutputChannelNames",
    con: "packages/server/src/bootstrap.ts:resolveOutputChannelNames",
    wir: true,
    ui: "multiselect",
    tid: "B02",
  }),
  g("outputs.routes.rules[].match.trigger", {
    t: "ZodString",
    own: "business",
    cap: "ordered legacy rules; order is significant",
    res: "routeMatchesEvent",
    con: "packages/server/src/bootstrap.ts:routeMatchesEvent",
    wir: true,
    ui: "select",
    tid: "B02",
  }),
  g("outputs.routes.rules[].match.target_kind", {
    t: "ZodEnum",
    own: "business",
    res: "routeMatchesEvent",
    con: "packages/server/src/bootstrap.ts:routeMatchesEvent",
    wir: true,
    ui: "select",
    tid: "B02",
  }),
  g("outputs.routes.rules[].match.repo_ref", {
    t: "ZodString",
    own: "business",
    cap: "exact repository reference; ordered legacy rules retain first-match semantics",
    res: "routeMatchesEvent",
    con: "packages/server/src/bootstrap.ts:routeMatchesEvent; packages/core/src/config-compiler.ts:resolveOutputChannelsLegacy",
    wir: true,
    ui: "text",
    tid: "B02",
  }),
  g("outputs.routes.rules[].line_comments", {
    t: "ZodString[]",
    own: "business",
    res: "resolveOutputChannelNames",
    con: "packages/server/src/bootstrap.ts:resolveOutputChannelNames",
    wir: true,
    ui: "multiselect",
    tid: "B02",
  }),
  g("outputs.routes.rules[].summary", {
    t: "ZodString[]",
    own: "business",
    res: "resolveOutputChannelNames",
    con: "packages/server/src/bootstrap.ts:resolveOutputChannelNames",
    wir: true,
    ui: "multiselect",
    tid: "B02",
  }),

  // ------------------------------------------------------- channels (entity)
  g("outputs.channels[].name", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    res: "resolveOutputChannelNames",
    con: "packages/server/src/bootstrap.ts:resolveOutputChannelNames",
    wir: true,
    ui: "text",
  }),
  g("outputs.channels[].kind", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    cap: "built-in kinds validated by config-capabilities",
    con: "packages/server/src/bootstrap.ts:createChannelPublisherFromConfig",
    wir: true,
    ui: "select",
  }),
  g("outputs.channels[].app_id", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    cap: "feishu_app only",
    con: "packages/outputs/src/feishu-app.ts",
    wir: true,
    ui: "text",
  }),
  g("outputs.channels[].app_secret", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    cap: "feishu_app only; mutually exclusive with app_secret_env",
    con: "packages/outputs/src/feishu-app.ts",
    wir: true,
    ui: "secret-value",
  }),
  g("outputs.channels[].app_secret_env", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    cap: "feishu_app only",
    con: "packages/outputs/src/feishu-app.ts",
    wir: true,
    ui: "secret-ref",
  }),
  g("outputs.channels[].receive_id", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    cap: "feishu_app only",
    con: "packages/outputs/src/feishu-app.ts",
    wir: true,
    ui: "text",
  }),
  g("outputs.channels[].receive_id_type", {
    t: "ZodEnum",
    own: "entity",
    ent: "channel",
    cap: "feishu_app only; runtime default chat_id",
    con: "packages/outputs/src/feishu-app.ts",
    wir: true,
    ui: "select",
  }),
  g("outputs.channels[].member_directory.chat_id", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    cap: "feishu_app only",
    con: "packages/outputs/src/feishu-app.ts",
    wir: true,
    ui: "text",
  }),
  g("outputs.channels[].member_directory.cache_ttl_seconds", {
    t: "ZodNumber",
    own: "entity",
    ent: "channel",
    cap: "API directories; overrides outputs.author_resolution.directory_cache_ttl_seconds; runtime default 43200 (12h); 0 disables cache; max 604800 (7d)",
    con: "packages/outputs/src/feishu-app.ts + packages/outputs/src/social-im.ts:members",
    wir: true,
    ui: "number",
  }),
  g("outputs.channels[].member_directory.source", {
    t: "ZodLiteral",
    own: "entity",
    ent: "channel",
    cap: "feishu_api, slack_api or discord_api on matching app channels; file selects a strict YAML/JSON directory",
    wir: true,
    con: "packages/server/src/bootstrap.ts:resolveFileDirectoryMention + resolveSocialImAuthorId",
    ui: "select",
  }),
  g("outputs.channels[].member_directory.path", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    cap: "file source only; resolved against the config baseDir, never cwd",
    wir: true,
    con: "packages/server/src/bootstrap.ts:acquireFileDirectoryView → packages/server/src/im/member-directory-service.ts",
    ui: "text",
  }),
  g("outputs.channels[].member_directory.directory_id", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    cap: "file source only; names one directory inside the file",
    wir: true,
    con: "packages/server/src/bootstrap.ts:acquireFileDirectoryView directory selection",
    ui: "text",
  }),
  g("outputs.channels[].member_directory.identity_scope.kind", {
    t: "ZodEnum",
    own: "entity",
    ent: "channel",
    cap: "file source only; wecom_corp | feishu_app | feishu_tenant | slack_team | discord_guild | telegram_bot",
    wir: true,
    con: "packages/server/src/bootstrap.ts:acquireFileDirectoryView scope isolation",
    ui: "select",
  }),
  g("outputs.channels[].member_directory.identity_scope.id", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    cap: "file source only; corp/app/tenant/team/guild/bot namespace id",
    wir: true,
    con: "packages/server/src/bootstrap.ts:acquireFileDirectoryView scope isolation",
    ui: "text",
  }),
  g("outputs.channels[].member_directory.watch", {
    t: "ZodBoolean",
    own: "entity",
    ent: "channel",
    cap: "file source only; runtime default true; false keeps periodic reload",
    wir: true,
    con: "packages/server/src/im/member-directory-service.ts watcher control",
    ui: "toggle",
  }),
  g("outputs.channels[].member_directory.debounce_ms", {
    t: "ZodNumber",
    own: "entity",
    ent: "channel",
    cap: "file source only; runtime default 300; bounded 50–2000",
    wir: true,
    con: "packages/server/src/im/member-directory-service.ts debounce window",
    ui: "number",
  }),
  g("outputs.channels[].member_directory.poll_interval_seconds", {
    t: "ZodNumber",
    own: "entity",
    ent: "channel",
    cap: "file source only; runtime default 30; bounded 5–300",
    wir: true,
    con: "packages/server/src/im/member-directory-service.ts poll interval",
    ui: "number",
  }),
  g("outputs.channels[].member_directory.allowed_root", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    cap: "file source only; trusted root for real-path boundary checks; defaults to the config baseDir",
    wir: true,
    con: "packages/server/src/im/member-directory-service.ts real-path boundary",
    ui: "text",
  }),
  g("outputs.channels[].author_mappings.*", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    cap: "author to file member key, or social IM platform user ID without a file; mutually exclusive with user_mappings",
    wir: true,
    con: "packages/server/src/bootstrap.ts:resolveFileDirectoryMention + resolveSocialImAuthorId",
    ui: "text",
  }),
  g("outputs.channels[].connection", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    cap: "required for wecom_app, slack_app, discord_bot and telegram_bot; replaces inline credentials on feishu_app; rename/delete protected at publish",
    con: "packages/core/src/config-source.ts:collectEntityReferences + packages/core/src/config-publish.ts available-set reference integrity",
    wir: true,
    ui: "select",
  }),
  g("outputs.channels[].channel_id", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    cap: "slack_app/discord_bot only; exact channel id; readiness checks platform type and identity",
    con: "packages/server/src/bootstrap.ts:createOutputPublisherFromConfig",
    wir: true,
    ui: "text",
  }),
  g("outputs.channels[].chat_id", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    cap: "telegram_bot only; signed decimal id stored as a string",
    con: "packages/server/src/bootstrap.ts:createOutputPublisherFromConfig",
    wir: true,
    ui: "text",
  }),
  g("outputs.channels[].target.kind", {
    t: "ZodLiteral",
    own: "entity",
    ent: "channel",
    cap: "wecom_app only; recipients | appchat",
    wir: true,
    con: "packages/outputs/src/index.ts:createWeComAppDispatcher → packages/server/src/bootstrap.ts:createOutputPublisherFromConfig wecom_app branch",
    ui: "select",
  }),
  g("outputs.channels[].target.users", {
    t: "ZodString[]",
    own: "entity",
    ent: "channel",
    cap: "recipients target; ≤1000 userids",
    wir: true,
    con: "packages/outputs/src/index.ts:createWeComAppDispatcher → packages/server/src/bootstrap.ts wecom_app branch",
    ui: "multiselect",
  }),
  g("outputs.channels[].target.parties", {
    t: "ZodString[]",
    own: "entity",
    ent: "channel",
    cap: "recipients target; ≤100 party ids",
    wir: true,
    con: "packages/outputs/src/index.ts:createWeComAppDispatcher → packages/server/src/bootstrap.ts wecom_app branch",
    ui: "multiselect",
  }),
  g("outputs.channels[].target.tags", {
    t: "ZodString[]",
    own: "entity",
    ent: "channel",
    cap: "recipients target; ≤100 tag ids",
    wir: true,
    con: "packages/outputs/src/index.ts:createWeComAppDispatcher → packages/server/src/bootstrap.ts wecom_app branch",
    ui: "multiselect",
  }),
  g("outputs.channels[].target.chat_id", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    cap: "appchat target; group must be created by the same application",
    wir: true,
    con: "packages/outputs/src/index.ts:createWeComAppDispatcher → packages/server/src/bootstrap.ts wecom_app branch",
    ui: "text",
  }),
  g("outputs.channels[].user_mappings.*", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    cap: "feishu_app only; exact author or submitter workspace to open_id",
    con: "packages/outputs/src/feishu-members.ts",
    wir: true,
    ui: "map",
  }),
  g("outputs.channels[].trigger", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    con: "packages/server/src/bootstrap.ts channel trigger lookup",
    wir: true,
    ui: "select",
  }),
  g("outputs.channels[].templates.problem", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    cap: "named reference into outputs.templates; wins over workspace/built-in lookup",
    con: "packages/server/src/bootstrap.ts:createChannelRendering",
    wir: true,
    ui: "select",
  }),
  g("outputs.channels[].templates.summary", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    cap: "named reference into outputs.templates; wins over workspace/built-in lookup",
    con: "packages/server/src/bootstrap.ts:createChannelRendering",
    wir: true,
    ui: "select",
  }),
  g("outputs.channels[].mention_author", {
    t: "ZodBoolean",
    own: "entity",
    ent: "channel",
    res: "shouldMentionAuthor",
    con: "packages/server/src/bootstrap.ts:shouldMentionAuthor",
    wir: true,
    ui: "toggle",
  }),
  g("outputs.channels[].guess_author", {
    t: "ZodBoolean",
    own: "entity",
    ent: "channel",
    cap: "directory channels; feishu_app defaults true, file/social IM defaults false; enables workspace heuristics and model fallback",
    con: "packages/outputs/src/channel-identity.ts",
    wir: true,
    ui: "toggle",
  }),
  g("outputs.channels[].mention_fallback", {
    t: "ZodEnum",
    own: "entity",
    ent: "channel",
    res: "buildAuthorResolutionOptions",
    con: "packages/server/src/bootstrap.ts:buildAuthorResolutionOptions",
    wir: true,
    ui: "select",
  }),
  g("outputs.channels[].no_problems.action", {
    t: "ZodEnum",
    own: "entity",
    ent: "channel",
    res: "resolveNoProblemsAction",
    con: "packages/server/src/bootstrap.ts:resolveNoProblemsAction",
    wir: true,
    ui: "select",
    tid: "R09",
  }),
  g("outputs.channels[].no_findings", {
    t: "ZodNever",
    own: "entity",
    ent: "channel",
    ss: "removed",
    wir: false,
    st: "removed alias; rejected by schema",
    ui: "toggle",
    tid: "B03",
  }),
  g("outputs.channels[].commit_url_template", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    con: "packages/server/src/bootstrap.ts:createChannelRendering",
    wir: true,
    ui: "path-template",
  }),
  g("outputs.channels[].revision_url_template", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    con: "packages/server/src/bootstrap.ts:createChannelRendering",
    wir: true,
    ui: "path-template",
  }),
  g("outputs.channels[].change_url_template", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    con: "packages/server/src/bootstrap.ts:createChannelRendering",
    wir: true,
    ui: "path-template",
  }),
  g("outputs.channels[].marker_prefix", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    cap: "problem issue kinds",
    con: "packages/server/src/bootstrap.ts problem issue dispatchers",
    wir: true,
    ui: "text",
  }),
  g("outputs.channels[].marker_label", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    cap: "problem issue kinds",
    con: "packages/server/src/bootstrap.ts problem issue dispatchers",
    wir: true,
    ui: "text",
  }),
  g("outputs.channels[].label_ids", {
    t: "ZodNumber[]",
    own: "entity",
    ent: "channel",
    cap: "gitea_problem_issue only; unread on github_problem_issue/gitlab_problem_issue",
    con: "packages/server/src/bootstrap.ts:createGiteaProblemIssueDispatcher",
    wir: true,
    ui: "multiselect",
  }),
  g("outputs.channels[].labels", {
    t: "ZodString[]",
    own: "entity",
    ent: "channel",
    cap: "github_problem_issue/gitlab_problem_issue only; unread on gitea_problem_issue",
    con: "packages/server/src/bootstrap.ts:createGithubProblemIssueDispatcher createGitlabProblemIssueDispatcher",
    wir: true,
    ui: "multiselect",
  }),
  g("outputs.channels[].issue_mode", {
    t: "ZodEnum",
    own: "entity",
    ent: "channel",
    cap: "problem issue kinds",
    con: "packages/server/src/bootstrap.ts problem issue dispatchers",
    wir: true,
    ui: "select",
  }),
  g("outputs.channels[].image_connection", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    cap: "feishu_bot only, enabled Feishu app connection for uploading report images",
    con: "packages/server/src/bootstrap.ts feishuWebhookImages",
    wir: true,
    ui: "text",
  }),
  g("outputs.channels[].issue_link_card", {
    t: "ZodEnum",
    own: "entity",
    ent: "channel",
    cap: "feishu_bot/feishu_app/wecom_bot/wecom_app only; message content level when an issue or PR/MR detail link exists; runtime default brief",
    con: "packages/server/src/bootstrap.ts feishu and wecom dispatchers",
    wir: true,
    ui: "select",
  }),
  g("outputs.channels[].resolved_action", {
    t: "ZodEnum",
    own: "entity",
    ent: "channel",
    cap: "delete is gitea_problem_issue/gitlab_problem_issue only",
    con: "packages/server/src/bootstrap.ts problem issue dispatchers",
    wir: true,
    ui: "select",
  }),
  g("outputs.channels[].reopen_on_recurrence", {
    t: "ZodBoolean",
    own: "entity",
    ent: "channel",
    cap: "consolidated PR issues with confirmed closure receipts",
    con: "packages/server/src/bootstrap.ts problem issue dispatchers",
    wir: true,
    ui: "toggle",
  }),
  g("outputs.channels[].assign_committer", {
    t: "ZodBoolean",
    own: "entity",
    ent: "channel",
    cap: "problem issue kinds",
    con: "packages/server/src/bootstrap.ts problem issue dispatchers",
    wir: true,
    ui: "toggle",
  }),
  g("outputs.channels[].owners_file", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    cap: "problem issue kinds",
    con: "packages/server/src/bootstrap.ts problem issue dispatchers",
    wir: true,
    ui: "text",
  }),
  g("outputs.channels[].add_owners_as_assignees", {
    t: "ZodBoolean",
    own: "entity",
    ent: "channel",
    cap: "problem issue kinds",
    con: "packages/server/src/bootstrap.ts problem issue dispatchers",
    wir: true,
    ui: "toggle",
  }),
  g("outputs.channels[].severity_label_prefix", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    cap: "pr review and problem issue kinds; unread on plain issue kinds",
    con: "packages/server/src/bootstrap.ts pr review dispatchers",
    wir: true,
    ui: "text",
  }),
  g("outputs.channels[].severity_label_colors.*", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    cap: "pr review and problem issue kinds",
    con: "packages/server/src/bootstrap.ts pr review dispatchers",
    wir: true,
    ui: "text",
  }),
  g("outputs.channels[].review_mode", {
    t: "ZodEnum",
    own: "entity",
    ent: "channel",
    cap: "gitea_pr_review/github_pr_review only",
    con: "packages/server/src/bootstrap.ts pr review dispatchers",
    wir: true,
    ui: "select",
  }),
  g("outputs.channels[].review_event", {
    t: "ZodEnum",
    own: "entity",
    ent: "channel",
    cap: "gitea_pr_review/github_pr_review only",
    con: "packages/server/src/bootstrap.ts pr review dispatchers",
    wir: true,
    ui: "select",
  }),
  g("outputs.channels[].review_update_strategy", {
    t: "ZodEnum",
    own: "entity",
    ent: "channel",
    cap: "gitea_pr_review/github_pr_review only",
    con: "packages/server/src/bootstrap.ts pr review dispatchers",
    wir: true,
    ui: "select",
  }),
  g("outputs.channels[].notify_feishu.webhook_url_env", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    cap: "problem issue kinds",
    con: "packages/server/src/bootstrap.ts problem issue dispatchers",
    wir: true,
    ui: "secret-ref",
  }),
  g("outputs.channels[].notify_feishu.webhook_url", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    cap: "problem issue kinds; mutually exclusive with webhook_url_env",
    con: "packages/server/src/bootstrap.ts problem issue dispatchers",
    wir: true,
    ui: "secret-value",
  }),
  g("outputs.channels[].notify_feishu.secret_env", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    cap: "problem issue kinds",
    con: "packages/server/src/bootstrap.ts problem issue dispatchers",
    wir: true,
    ui: "secret-ref",
  }),
  g("outputs.channels[].notify_feishu.secret", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    cap: "problem issue kinds; mutually exclusive with secret_env",
    con: "packages/server/src/bootstrap.ts problem issue dispatchers",
    wir: true,
    ui: "secret-value",
  }),
  g("outputs.channels[].base_url", {
    t: "ZodUnknown",
    own: "entity",
    ent: "channel",
    ss: "passthrough",
    con: "packages/server/src/bootstrap.ts channel base_url override",
    wir: true,
    ui: "text",
  }),
  g("outputs.channels[].token_env", {
    t: "ZodUnknown",
    own: "entity",
    ent: "channel",
    ss: "passthrough",
    con: "packages/server/src/bootstrap.ts channel token override",
    wir: true,
    ui: "secret-ref",
  }),
  g("outputs.channels[].token", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    cap: "mutually exclusive with token_env",
    con: "packages/server/src/bootstrap.ts channel token override",
    wir: true,
    ui: "secret-value",
  }),
  g("outputs.channels[].owner", {
    t: "ZodUnknown",
    own: "entity",
    ent: "channel",
    ss: "passthrough",
    con: "packages/server/src/bootstrap.ts channel owner override",
    wir: true,
    ui: "text",
  }),
  g("outputs.channels[].repo", {
    t: "ZodUnknown",
    own: "entity",
    ent: "channel",
    ss: "passthrough",
    con: "packages/server/src/bootstrap.ts channel repo override",
    wir: true,
    ui: "text",
  }),
  g("outputs.channels[].webhook_url_env", {
    t: "ZodUnknown",
    own: "entity",
    ent: "channel",
    ss: "passthrough",
    cap: "feishu_bot/wecom_bot",
    con: "packages/server/src/bootstrap.ts bot dispatchers",
    wir: true,
    ui: "secret-ref",
  }),
  g("outputs.channels[].webhook_url", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    cap: "feishu_bot/wecom_bot; mutually exclusive with webhook_url_env",
    con: "packages/server/src/bootstrap.ts bot dispatchers",
    wir: true,
    ui: "secret-value",
  }),
  g("outputs.channels[].secret_env", {
    t: "ZodUnknown",
    own: "entity",
    ent: "channel",
    ss: "passthrough",
    cap: "feishu_bot only; unread on wecom_bot",
    con: "packages/server/src/bootstrap.ts:createFeishuBotDispatcher",
    wir: true,
    ui: "secret-ref",
  }),
  g("outputs.channels[].secret", {
    t: "ZodString",
    own: "entity",
    ent: "channel",
    cap: "feishu_bot only; mutually exclusive with secret_env",
    con: "packages/server/src/bootstrap.ts:createFeishuBotDispatcher",
    wir: true,
    ui: "secret-value",
  }),
  g("outputs.channels[].mentioned_mobile_list", {
    t: "ZodUnknown",
    own: "entity",
    ent: "channel",
    ss: "passthrough",
    cap: "wecom_bot only",
    con: "packages/server/src/bootstrap.ts:createWeComBotDispatcher",
    wir: true,
    ui: "multiselect",
  }),
  g("outputs.channels[].project_id", {
    t: "ZodUnknown",
    own: "entity",
    ent: "channel",
    ss: "passthrough",
    cap: "gitlab_mr_review/gitlab_problem_issue only",
    con: "packages/server/src/bootstrap.ts gitlab dispatchers",
    wir: true,
    ui: "text",
  }),
  g("outputs.channels[].merge_request_iid", {
    t: "ZodUnknown",
    own: "entity",
    ent: "channel",
    ss: "passthrough",
    cap: "gitlab_mr_review only",
    con: "packages/server/src/bootstrap.ts:createGitlabMergeRequestReviewDispatcher",
    wir: true,
    ui: "number",
  }),

  // ------------------------------------------------------- prompts
  // Named system-prompt documents; the wildcard row IS the whole record value
  // (a markdown document with optional frontmatter), edited on the Prompts page.
  g("prompts.system.*", {
    t: "ZodString",
    own: "entity",
    ent: "prompt",
    cap: "display text, never sealed as a credential",
    con: "packages/server/src/bootstrap.ts prompt resolvers",
    wir: true,
    ui: "document",
  }),

  // ------------------------------------------------------- queue
  g("queue.kind", {
    t: "ZodEnum",
    d: "memory",
    own: "bootstrap",
    cap: "rabbitmq reserved; rejected at bootstrap",
    con: "packages/core/src/queue-factory.ts:createQueueFromConfig",
    wir: true,
    ui: "select",
  }),
  g("queue.sqlite.path", {
    t: "ZodString",
    own: "bootstrap",
    con: "packages/core/src/sqlite-queue.ts",
    wir: true,
    ui: "text",
  }),
  g("queue.sqlite.lock_ttl_seconds", {
    t: "ZodNumber",
    own: "bootstrap",
    con: "packages/core/src/sqlite-queue.ts",
    wir: true,
    ui: "number",
  }),
  g("queue.workers.concurrency", {
    t: "ZodNumber",
    own: "business",
    res: "claim-time limiter",
    con: "packages/server/src/bootstrap.ts worker options",
    wir: true,
    ui: "number",
    tid: "H17",
  }),
  g("queue.workers.per_workspace_concurrency", {
    t: "ZodNumber",
    own: "business",
    con: "packages/server/src/bootstrap.ts worker options",
    wir: true,
    ui: "number",
    tid: "H17",
  }),
  g("queue.workers.lock_ttl_seconds", {
    t: "ZodNumber",
    own: "business",
    wir: false,
    st: "reserved; lock expiry is configured by the queue backend",
    ui: "number",
  }),
  g("queue.rate_limit.per_provider_rps.*", {
    t: "ZodNumber",
    own: "business",
    con: "packages/server/src/bootstrap.ts rate limiter wiring",
    wir: true,
    ui: "number",
    tid: "H17",
  }),
  g("queue.retry.attempts", {
    t: "ZodNumber",
    own: "business",
    res: "resolveTriggerRetryConfig",
    con: "packages/server/src/bootstrap.ts:resolveTriggerRetryConfig",
    wir: true,
    ui: "number",
  }),
  g("queue.retry.backoff.kind", {
    t: "ZodEnum",
    own: "business",
    res: "resolveTriggerRetryConfig",
    con: "packages/server/src/bootstrap.ts:resolveTriggerRetryConfig",
    wir: true,
    ui: "select",
  }),
  g("queue.retry.backoff.base_ms", {
    t: "ZodNumber",
    own: "business",
    res: "resolveTriggerRetryConfig",
    con: "packages/server/src/bootstrap.ts:resolveTriggerRetryConfig",
    wir: true,
    ui: "number",
  }),
  g("queue.retry.backoff.max_ms", {
    t: "ZodNumber",
    own: "business",
    res: "resolveTriggerRetryConfig",
    con: "packages/server/src/bootstrap.ts:resolveTriggerRetryConfig",
    wir: true,
    ui: "number",
  }),
  g("queue.retry.backoff.jitter", {
    t: "ZodBoolean",
    own: "business",
    res: "resolveTriggerRetryConfig",
    con: "packages/server/src/bootstrap.ts:resolveTriggerRetryConfig",
    wir: true,
    ui: "toggle",
  }),
  g("queue.dead_letter.enabled", {
    t: "ZodBoolean",
    own: "business",
    wir: false,
    st: "reserved; no runtime consumer",
    ui: "toggle",
  }),
  g("queue.dead_letter.max_age_hours", {
    t: "ZodNumber",
    own: "business",
    wir: false,
    st: "reserved; no runtime consumer",
    ui: "number",
  }),

  // ------------------------------------------------------- agent / sandbox / search
  g("agent.default", {
    t: "ZodEnum",
    d: "builtin",
    own: "business",
    res: "resolveAgentAdapterFromConfig",
    con: "packages/server/src/bootstrap.ts:resolveAgentAdapterFromConfig",
    wir: true,
    ui: "select",
    tid: "H03",
  }),
  g("agent.timeout_seconds", {
    t: "ZodNumber",
    d: 1800,
    own: "business",
    con: "packages/server/src/bootstrap.ts agent options",
    wir: true,
    ui: "number",
  }),
  g("agent.review_progress_hints", {
    t: "ZodBoolean",
    cap: "Enabled by default for built-in reviews. Set false to omit progress hints.",
    own: "business",
    wir: true,
    con: "packages/server/src/builtin-agent-process.ts reviewProgressHints",
    ui: "toggle",
  }),
  g("agent.auto_approve", {
    t: "ZodBoolean",
    d: true,
    own: "business",
    wir: true,
    con: "packages/server/src/review-orchestrator.ts agent spawn options",
    ui: "toggle",
    tid: "H03",
  }),
  g("agent.sandbox.kind", {
    t: "ZodEnum",
    own: "business",
    cap: "k8s_pod/firecracker reserved; unset kind auto-detects with native fallback, explicit container kinds must not silently fall back to native",
    res: "createSandboxBackendFromConfig",
    con: "packages/sandbox/src/factory.ts:resolveSandboxKind",
    wir: true,
    ui: "select",
    tid: "H04",
  }),
  g("agent.sandbox.engine", {
    t: "ZodEnum",
    own: "business",
    res: "createSandboxBackendFromConfig",
    con: "packages/sandbox/src/factory.ts:resolveSandboxKind",
    wir: true,
    ui: "select",
  }),
  g("agent.sandbox.image", {
    t: "ZodString",
    own: "business",
    res: "createSandboxBackendFromConfig",
    con: "packages/server/src/bootstrap.ts:createSandboxBackendFromConfig",
    wir: true,
    ui: "text",
  }),
  g("agent.context_compaction.auto", {
    t: "ZodBoolean",
    d: true,
    own: "business",
    con: "packages/server/src/bootstrap.ts agent options",
    wir: true,
    ui: "toggle",
  }),
  g("agent.context_compaction.threshold_percent", {
    t: "ZodNumber",
    own: "business",
    con: "packages/server/src/bootstrap.ts agent options",
    wir: true,
    ui: "number",
  }),
  g("agent.context_compaction.trigger_tokens", {
    t: "ZodNumber",
    own: "business",
    cap: "built-in Pi SDK worker only",
    con: "packages/server/src/builtin-agent-process.ts",
    wir: true,
    ui: "number",
  }),
  g("agent.context_compaction.prune", {
    t: "ZodBoolean",
    d: true,
    own: "business",
    con: "packages/server/src/bootstrap.ts agent options",
    wir: true,
    ui: "toggle",
  }),
  g("agent.web_search.enabled", {
    t: "ZodBoolean",
    d: false,
    own: "business",
    cap: "built-in web search",
    con: "packages/server/src/builtin-search.ts",
    wir: true,
    ui: "toggle",
    tid: "H03",
  }),
  g("agent.web_search.providers", {
    t: "ZodString[]",
    d: [],
    own: "business",
    con: "packages/agents/src/web-search.ts",
    wir: true,
    ui: "multiselect",
  }),
  g("agent.web_search.exclude", {
    t: "ZodString[]",
    d: [],
    own: "business",
    con: "packages/agents/src/web-search.ts",
    wir: true,
    ui: "multiselect",
  }),
  g("agent.web_search.timeout_seconds", {
    t: "ZodNumber",
    own: "business",
    cap: "built-in web search",
    con: "packages/server/src/builtin-search.ts",
    wir: true,
    ui: "number",
  }),
  g("agent.web_search.credentials.*", {
    t: "union",
    own: "business",
    con: "packages/agents/src/web-search.ts",
    wir: true,
    ui: "secret-ref",
    cap: "env var name string or { value } literal",
  }),
  g("agent.web_search.searxng.endpoint", {
    t: "ZodString",
    own: "business",
    cap: "built-in web search",
    con: "packages/server/src/builtin-search.ts",
    wir: true,
    ui: "text",
  }),
  g("agent.web_search.searxng.categories", {
    t: "ZodString",
    own: "business",
    cap: "built-in web search",
    con: "packages/server/src/builtin-search.ts",
    wir: true,
    ui: "text",
  }),
  g("agent.web_search.searxng.engines", {
    t: "ZodString",
    own: "business",
    cap: "built-in web search",
    con: "packages/server/src/builtin-search.ts",
    wir: true,
    ui: "text",
  }),
  g("agent.web_search.searxng.language", {
    t: "ZodString",
    own: "business",
    cap: "built-in web search",
    con: "packages/server/src/builtin-search.ts",
    wir: true,
    ui: "text",
  }),
  g("agent.web_search.searxng.safesearch", {
    t: "ZodNumber",
    own: "business",
    cap: "built-in web search",
    con: "packages/server/src/builtin-search.ts",
    wir: true,
    ui: "number",
  }),

  // ------------------------------------------------------- compression
  g("compression.trigger_tokens", {
    t: "ZodNumber",
    own: "business",
    res: "toCompressionConfig",
    con: "packages/server/src/bootstrap.ts:toCompressionConfig",
    wir: true,
    ui: "number",
  }),
  g("compression.max_input_ratio", {
    t: "ZodNumber",
    own: "business",
    res: "toCompressionConfig",
    con: "packages/server/src/bootstrap.ts:toCompressionConfig",
    wir: true,
    ui: "number",
  }),
  g("compression.summarize_model_role", {
    t: "ZodString",
    own: "business",
    res: "resolveSummarizeModelFromChain",
    con: "packages/server/src/bootstrap.ts:resolveSummarizeModelFromChain",
    wir: true,
    ui: "select",
  }),
  g("compression.keep_hunks_top_k", {
    t: "ZodNumber",
    own: "business",
    res: "toCompressionConfig",
    con: "packages/server/src/bootstrap.ts:toCompressionConfig",
    wir: true,
    ui: "number",
  }),
  g("compression.context_lines", {
    t: "ZodNumber",
    own: "business",
    res: "toCompressionConfig",
    con: "packages/server/src/bootstrap.ts:toCompressionConfig",
    wir: true,
    ui: "number",
  }),
  g("compression.per_model_overrides.*.trigger_tokens", {
    t: "ZodNumber",
    own: "business",
    res: "toCompressionConfig",
    con: "packages/server/src/bootstrap.ts:toCompressionConfig",
    wir: true,
    ui: "number",
  }),

  // ------------------------------------------------------- review tree (×3 layers)
  ...reviewTreeRows(),

  // ------------------------------------------------------- workspaces
  g("workspaces.cache.max_total_gb", {
    t: "ZodNumber",
    d: 50,
    own: "business",
    wir: false,
    st: "schema-only; workspace cache GC is not implemented",
    ui: "number",
  }),
  g("workspaces.cache.eviction", {
    t: "ZodEnum",
    d: "lru",
    own: "business",
    wir: false,
    st: "schema-only; workspace cache GC is not implemented",
    ui: "select",
  }),
  g("workspaces.cache.ttl_days", {
    t: "ZodNumber",
    d: 30,
    own: "business",
    wir: false,
    st: "schema-only; workspace cache GC is not implemented",
    ui: "number",
  }),
  row(
    "workspaces.defaults.model_chain",
    DEFAULTS_ONLY,
    "llm.default_model_chain",
    {
      t: "ZodString",
      own: "business",
      res: "resolveModelChainNames",
      con: "packages/server/src/bootstrap.ts:resolveModelChainNames",
      wir: true,
      ui: "select",
    },
  ),
  row(
    "workspaces.defaults.triage_model_chain",
    DEFAULTS_ONLY,
    "llm.triage_model_chain",
    {
      t: "ZodString",
      own: "business",
      res: "resolveModelChainNames",
      con: "packages/server/src/bootstrap.ts:resolveModelChainNames",
      wir: true,
      ui: "select",
    },
  ),
  row(
    "workspaces.defaults.author_resolution_model_chain",
    DEFAULTS_ONLY,
    "llm.author_resolution_model_chain",
    {
      t: "ZodString",
      own: "business",
      res: "resolveAuthorModelChainName",
      con: "packages/server/src/bootstrap.ts:resolveAuthorModelChainName",
      wir: true,
      ui: "select",
    },
  ),
  row("workspaces.defaults.agent.default", DEFAULTS_ONLY, "agent.default", {
    t: "ZodEnum",
    own: "business",
    wir: true,
    con: "packages/server/src/bootstrap.ts:resolveRunOptions",
    ui: "select",
    tid: "H03",
  }),
  row(
    "workspaces.defaults.prompt.base_system_prompt_file",
    DEFAULTS_ONLY,
    undefined,
    {
      t: "ZodString",
      own: "business",
      con: "packages/server/src/bootstrap.ts prompt loader",
      wir: true,
      ui: "text",
    },
  ),
  row("workspaces.defaults.prompt.system_prompt", DEFAULTS_ONLY, undefined, {
    t: "ZodString",
    own: "business",
    cap: "named reference into prompts.system; replaces the built-in base prompt",
    con: "packages/server/src/bootstrap.ts baseSystemPromptResolver",
    wir: true,
    ui: "select",
  }),
  row(
    "workspaces.defaults.prompt.extra_system_prompt",
    DEFAULTS_ONLY,
    undefined,
    {
      t: "ZodString",
      own: "business",
      cap: "named reference into prompts.system; appended after the resolved base prompt",
      con: "packages/server/src/bootstrap.ts extraSystemPromptResolver",
      wir: true,
      ui: "select",
    },
  ),
  row("workspaces.defaults.prompt.force_skills", DEFAULTS_ONLY, undefined, {
    t: "ZodString[]",
    own: "business",
    con: "packages/server/src/bootstrap.ts prompt loader",
    wir: true,
    ui: "multiselect",
  }),
  row(
    "workspaces.instances.*.model_chain",
    WORKSPACE_ONLY,
    "llm.default_model_chain",
    {
      t: "ZodString",
      own: "entity",
      ent: "workspace",
      res: "resolveModelChainNames",
      con: "packages/server/src/bootstrap.ts:resolveModelChainNames",
      wir: true,
      ui: "select",
    },
  ),
  row("workspaces.instances.*.enabled", WORKSPACE_ONLY, undefined, {
    t: "ZodBoolean",
    own: "entity",
    ent: "workspace",
    con: "packages/core/src/config-resolution.ts:resolveWorkspaceForSource",
    wir: true,
    ui: "toggle",
    tid: "W12",
  }),
  row(
    "workspaces.instances.*.triage_model_chain",
    WORKSPACE_ONLY,
    "llm.triage_model_chain",
    {
      t: "ZodString",
      own: "entity",
      ent: "workspace",
      res: "resolveModelChainNames",
      con: "packages/server/src/bootstrap.ts:resolveModelChainNames",
      wir: true,
      ui: "select",
    },
  ),
  row(
    "workspaces.instances.*.author_resolution_model_chain",
    WORKSPACE_ONLY,
    "llm.author_resolution_model_chain",
    {
      t: "ZodString",
      own: "entity",
      ent: "workspace",
      res: "resolveAuthorModelChainName",
      con: "packages/server/src/bootstrap.ts:resolveAuthorModelChainName",
      wir: true,
      ui: "select",
    },
  ),
  row("workspaces.instances.*.source_repo.trigger", WORKSPACE_ONLY, undefined, {
    t: "ZodString",
    own: "entity",
    ent: "workspace",
    cap: "legacy exact binding; mutually exclusive with v2 match",
    res: "resolveWorkspaceIdFromTrigger",
    con: "packages/server/src/bootstrap.ts:resolveWorkspaceIdFromTrigger",
    wir: true,
    ui: "select",
    tid: "W10",
  }),
  row("workspaces.instances.*.source_repo.repo", WORKSPACE_ONLY, undefined, {
    t: "ZodString",
    own: "entity",
    ent: "workspace",
    res: "resolveWorkspaceIdFromTrigger",
    con: "packages/server/src/bootstrap.ts:resolveWorkspaceIdFromTrigger",
    wir: true,
    ui: "text",
    tid: "W10",
  }),
  g("workspaces.root", {
    t: "ZodString",
    own: "entity",
    ent: "workspace",
    cap: "layout root for v2 isolated instances; relative paths resolve against the server base directory",
    con: "packages/server/src/workspace-runtime.ts:createWorkspaceRuntime",
    wir: true,
    ui: "text",
    tid: "L01",
  }),
  row("workspaces.instances.*.match[].id", WORKSPACE_ONLY, undefined, {
    t: "ZodString",
    own: "entity",
    ent: "workspace",
    con: "packages/core/src/config-resolution.ts:resolveWorkspaceForSource",
    wir: true,
    ui: "text",
    tid: "W01",
  }),
  row("workspaces.instances.*.match[].triggers", WORKSPACE_ONLY, undefined, {
    t: "ZodString[]",
    own: "entity",
    ent: "workspace",
    con: "packages/core/src/config-resolution.ts:resolveWorkspaceForSource",
    wir: true,
    ui: "multiselect",
    tid: "W01",
  }),
  row("workspaces.instances.*.match[].source.*", WORKSPACE_ONLY, undefined, {
    t: "union",
    own: "entity",
    ent: "workspace",
    cap: "source field allowlist + budgets enforced (config-matcher)",
    con: "packages/core/src/config-resolution.ts:resolveWorkspaceForSource",
    wir: true,
    ui: "matcher",
    tid: "W01",
  }),
  row("workspaces.instances.*.work_path", WORKSPACE_ONLY, undefined, {
    t: "ZodString",
    own: "entity",
    ent: "workspace",
    cap: "compiled at parse with AST whitelist",
    con: "packages/core/src/config-workspace.ts:buildWorkspaceBinding",
    wir: true,
    ui: "path-template",
    tid: "L01",
  }),
  row("workspaces.instances.*.agent.default", WORKSPACE_ONLY, "agent.default", {
    t: "ZodEnum",
    own: "entity",
    ent: "workspace",
    wir: true,
    con: "packages/server/src/bootstrap.ts:resolveRunOptions",
    ui: "select",
    tid: "H03",
  }),
  row("workspaces.instances.*.triage.enabled", WORKSPACE_ONLY, undefined, {
    t: "ZodBoolean",
    d: false,
    own: "entity",
    ent: "workspace",
    res: "resolveIssueTriageOptions",
    con: "packages/server/src/bootstrap.ts:resolveIssueTriageOptions",
    wir: true,
    ui: "toggle",
  }),
  row("workspaces.instances.*.triage.actions", WORKSPACE_ONLY, undefined, {
    t: "ZodEnum[]",
    d: ["close"],
    own: "entity",
    ent: "workspace",
    res: "resolveIssueTriageOptions",
    con: "packages/server/src/bootstrap.ts:resolveIssueTriageOptions",
    wir: true,
    ui: "multiselect",
  }),
  row(
    "workspaces.instances.*.triage.categories_close",
    WORKSPACE_ONLY,
    undefined,
    {
      t: "ZodEnum[]",
      d: ["spam", "invalid"],
      own: "entity",
      ent: "workspace",
      res: "resolveIssueTriageOptions",
      con: "packages/server/src/bootstrap.ts:resolveIssueTriageOptions",
      wir: true,
      ui: "multiselect",
    },
  ),
  row("workspaces.instances.*.triage.events", WORKSPACE_ONLY, undefined, {
    t: "ZodEnum[]",
    d: ["issues"],
    own: "entity",
    ent: "workspace",
    res: "resolveIssueTriageOptions",
    con: "packages/server/src/bootstrap.ts:resolveIssueTriageOptions",
    wir: true,
    ui: "multiselect",
  }),
  row(
    "workspaces.instances.*.triage.custom_prompt",
    WORKSPACE_ONLY,
    undefined,
    {
      t: "ZodString",
      own: "entity",
      ent: "workspace",
      res: "resolveIssueTriageOptions",
      con: "packages/server/src/bootstrap.ts:resolveIssueTriageOptions",
      wir: true,
      ui: "text",
    },
  ),
  row("workspaces.instances.*.triage.dry_run", WORKSPACE_ONLY, undefined, {
    t: "ZodBoolean",
    d: false,
    own: "entity",
    ent: "workspace",
    res: "resolveIssueTriageOptions",
    con: "packages/server/src/bootstrap.ts:resolveIssueTriageOptions",
    wir: true,
    ui: "toggle",
  }),
  row(
    "workspaces.instances.*.prompt.base_system_prompt_file",
    WORKSPACE_ONLY,
    undefined,
    {
      t: "ZodString",
      own: "entity",
      ent: "workspace",
      con: "packages/server/src/bootstrap.ts prompt loader",
      wir: true,
      ui: "text",
    },
  ),
  row(
    "workspaces.instances.*.prompt.system_prompt",
    WORKSPACE_ONLY,
    undefined,
    {
      t: "ZodString",
      own: "entity",
      ent: "workspace",
      cap: "named reference into prompts.system; replaces the built-in base prompt",
      con: "packages/server/src/bootstrap.ts baseSystemPromptResolver",
      wir: true,
      ui: "select",
    },
  ),
  row(
    "workspaces.instances.*.prompt.extra_system_prompt",
    WORKSPACE_ONLY,
    undefined,
    {
      t: "ZodString",
      own: "entity",
      ent: "workspace",
      cap: "named reference into prompts.system; appended after the resolved base prompt",
      con: "packages/server/src/bootstrap.ts extraSystemPromptResolver",
      wir: true,
      ui: "select",
    },
  ),
  row("workspaces.instances.*.prompt.force_skills", WORKSPACE_ONLY, undefined, {
    t: "ZodString[]",
    own: "entity",
    ent: "workspace",
    con: "packages/server/src/bootstrap.ts prompt loader",
    wir: true,
    ui: "multiselect",
  }),
  row("workspaces.instances.*.auth.api_key_env", WORKSPACE_ONLY, undefined, {
    t: "ZodString",
    own: "entity",
    ent: "workspace",
    res: "resolveAuthConfig",
    con: "packages/server/src/bootstrap.ts:resolveAuthConfig",
    wir: true,
    ui: "secret-ref",
  }),
  row("workspaces.instances.*.auth.api_key", WORKSPACE_ONLY, undefined, {
    t: "ZodString",
    own: "entity",
    ent: "workspace",
    res: "resolveAuthConfig",
    con: "packages/server/src/bootstrap.ts:resolveAuthConfig",
    wir: true,
    ui: "secret-value",
    cap: "mutually exclusive with api_key_env",
  }),
  row("workspaces.instances.*.auth.enabled", WORKSPACE_ONLY, undefined, {
    t: "ZodBoolean",
    d: true,
    own: "entity",
    ent: "workspace",
    res: "resolveAuthConfig",
    con: "packages/server/src/bootstrap.ts:resolveAuthConfig",
    wir: true,
    ui: "toggle",
  }),
  ...workspaceOutputsRows(),
  ...workspaceSandboxRows(),
  ...contextRepositoryRows(),
  ...workspaceAgentRows(),
  ...piPackageRows(),
  g("agent.improvement_loop.model_chain", {
    t: "ZodString", ui: "select", own: "business", wir: true, tid: "D01",
    con: "packages/server/src/agent-orchestration-runtime.ts",
  }),
  g("agent.improvement_loop.knowledge_dir", {
    t: "ZodString", ui: "text", own: "business", wir: true, tid: "D01",
    con: "packages/server/src/agent-improvement-loop.ts",
  }),
  g("agent.improvement_loop.max_knowledge_mib", {
    t: "ZodNumber", ui: "number", own: "business", wir: true, tid: "D04",
    con: "packages/store/src/agent-orchestration.ts:writeImprovementLibrary",
  }),

  // -------------------------------------------------- im (IM plan)
  // Map entities registered since IM-02. `wired` reflects audited runtime
  // consumers today: the config pipeline itself (reference integrity in
  // config-source/config-publish, credential sealing and destination grants
  // in config-secret-sealing/config-secret-policy, channel-connection kind
  // checks in config.ts) provably reads these fields, with tests in the
  // config-publish / config-secret-policy / config-secret-sealing /
  // im-config suites. Senders, callbacks and workers flip the remaining rows
  // as IM-04+ lands their consumers.
  g("im.connections.*.kind", {
    t: "ZodLiteral",
    own: "entity",
    ent: "im_connection",
    cap: "wecom_app | wecom_aibot | feishu_app | slack_app | discord_bot | telegram_bot; never a VCS trigger kind",
    con: "packages/core/src/config-source.ts:collectEntityReferences + packages/core/src/config.ts appConfigRefinement connection kind check",
    wir: true,
    ui: "select",
  }),
  g("im.connections.*.enabled", {
    t: "ZodBoolean",
    own: "entity",
    ent: "im_connection",
    cap: "runtime default true; disabled connections stop receiving (LC reconciles within 30s, callbacks answer 503)",
    wir: true,
    ui: "toggle",
  }),
  g("im.connections.*.corp_id", {
    t: "ZodString",
    own: "entity",
    ent: "im_connection",
    cap: "wecom_app/wecom_aibot; local identity domain, not carried inside aibot payloads",
    con: "packages/core/src/config-secret-policy.ts:destinationContext credential destination binding",
    wir: true,
    ui: "text",
  }),
  g("im.connections.*.agent_id", {
    t: "ZodNumber",
    own: "entity",
    ent: "im_connection",
    cap: "wecom_app only; positive integer",
    con: "packages/core/src/config-secret-policy.ts:destinationContext credential destination binding",
    wir: true,
    ui: "number",
  }),
  g("im.connections.*.app_secret", {
    t: "ZodString",
    own: "entity",
    ent: "im_connection",
    cap: "wecom_app/feishu_app; mutually exclusive with app_secret_env; sealed at persistence boundaries",
    con: "packages/core/src/config-secret-sealing.ts:sealConfigSecretLiterals + config-secret-policy.ts literal grants",
    wir: true,
    ui: "secret-value",
  }),
  g("im.connections.*.app_secret_env", {
    t: "ZodString",
    own: "entity",
    ent: "im_connection",
    cap: "wecom_app/feishu_app; mutually exclusive with app_secret",
    con: "packages/core/src/config-secret-policy.ts:collectConfigSecretReferences",
    wir: true,
    ui: "secret-ref",
  }),
  g("im.connections.*.aibot_id", {
    t: "ZodString",
    own: "entity",
    ent: "im_connection",
    cap: "wecom_aibot only",
    con: "packages/core/src/config-secret-policy.ts:destinationContext credential destination binding",
    wir: true,
    ui: "text",
  }),
  g("im.connections.*.secret", {
    t: "ZodString",
    own: "entity",
    ent: "im_connection",
    cap: "wecom_aibot long-connection only; mutually exclusive with secret_env; sealed at persistence boundaries",
    con: "packages/core/src/config-secret-sealing.ts:sealConfigSecretLiterals + long-connection-service.ts credential resolution",
    wir: true,
    ui: "secret-value",
  }),
  g("im.connections.*.secret_env", {
    t: "ZodString",
    own: "entity",
    ent: "im_connection",
    cap: "wecom_aibot long-connection only; mutually exclusive with secret",
    con: "packages/server/src/im/long-connection-service.ts credential resolution",
    wir: true,
    ui: "secret-ref",
  }),
  g("im.connections.*.app_id", {
    t: "ZodString",
    own: "entity",
    ent: "im_connection",
    cap: "feishu_app or slack_app application identity",
    con: "packages/core/src/config-secret-policy.ts:destinationContext credential destination binding",
    wir: true,
    ui: "text",
  }),
  g("im.connections.*.base_url", {
    t: "ZodString",
    own: "entity",
    ent: "im_connection",
    cap: "feishu_app only; https://open.feishu.cn or https://open.larksuite.com",
    wir: false,
    st: "IM-10 protocol adapter wiring pending",
    ui: "text",
  }),
  g("im.connections.*.tenant_key", {
    t: "ZodString",
    own: "entity",
    ent: "im_connection",
    cap: "feishu_app only; required once callback is enabled",
    con: "packages/core/src/config-secret-policy.ts:destinationContext credential destination binding",
    wir: true,
    ui: "text",
  }),
  g("im.connections.*.team_id", {
    t: "ZodString",
    own: "entity",
    ent: "im_connection",
    cap: "slack_app workspace identity",
    con: "packages/outputs/src/social-im.ts:refreshReadiness",
    wir: true,
    ui: "text",
  }),
  g("im.connections.*.feedback_messages", {
    t: "ZodBoolean",
    own: "entity",
    ent: "im_connection",
    cap: "slack_app only, default false. Accept signed channel feedback messages, edits and deletions",
    con: "packages/server/src/im/protocol-social.ts:parseSlackFeedbackEvent",
    wir: true,
    ui: "toggle",
  }),
  g("im.connections.*.bot_user_id", {
    t: "ZodString",
    own: "entity",
    ent: "im_connection",
    cap: "slack_app bot user identity",
    con: "packages/outputs/src/social-im.ts:refreshReadiness",
    wir: true,
    ui: "text",
  }),
  g("im.connections.*.application_id", {
    t: "ZodString",
    own: "entity",
    ent: "im_connection",
    cap: "discord_bot application id; decimal string",
    con: "packages/outputs/src/social-im.ts:refreshReadiness",
    wir: true,
    ui: "text",
  }),
  g("im.connections.*.guild_id", {
    t: "ZodString",
    own: "entity",
    ent: "im_connection",
    cap: "discord_bot single guild identity; decimal string",
    con: "packages/outputs/src/social-im.ts:refreshReadiness",
    wir: true,
    ui: "text",
  }),
  g("im.connections.*.bot_id", {
    t: "ZodString",
    own: "entity",
    ent: "im_connection",
    cap: "telegram_bot numeric bot id stored as a string",
    con: "packages/outputs/src/social-im.ts:refreshReadiness",
    wir: true,
    ui: "text",
  }),
  g("im.connections.*.token", {
    t: "ZodString",
    own: "entity",
    ent: "im_connection",
    cap: "Slack/Discord/Telegram Bot API token; mutually exclusive with token_env; sealed",
    con: "packages/server/src/im/connections.ts:ImConnectionRegistry.social",
    wir: true,
    ui: "secret-value",
  }),
  g("im.connections.*.token_env", {
    t: "ZodString",
    own: "entity",
    ent: "im_connection",
    cap: "Slack/Discord/Telegram credential reference; mutually exclusive with token",
    con: "packages/server/src/im/connections.ts:ImConnectionRegistry.social",
    wir: true,
    ui: "secret-ref",
  }),
  g("im.connections.*.callback.signing_secret", {
    t: "ZodString",
    own: "entity",
    ent: "im_connection",
    cap: "slack_app HMAC secret; sealed; mutually exclusive with signing_secret_env",
    con: "packages/server/src/im/protocol-social.ts",
    wir: true,
    ui: "secret-value",
  }),
  g("im.connections.*.callback.signing_secret_env", {
    t: "ZodString",
    own: "entity",
    ent: "im_connection",
    con: "packages/server/src/im/social-callback.ts",
    wir: true,
    ui: "secret-ref",
  }),
  g("im.connections.*.callback.public_key", {
    t: "ZodString",
    own: "entity",
    ent: "im_connection",
    cap: "discord_bot Ed25519 public key; 64 hex characters; public data",
    con: "packages/server/src/im/protocol-social.ts",
    wir: true,
    ui: "text",
  }),
  g("im.connections.*.callback.secret_token", {
    t: "ZodString",
    own: "entity",
    ent: "im_connection",
    cap: "telegram_bot webhook secret; sealed; mutually exclusive with secret_token_env",
    con: "packages/server/src/im/protocol-social.ts",
    wir: true,
    ui: "secret-value",
  }),
  g("im.connections.*.callback.secret_token_env", {
    t: "ZodString",
    own: "entity",
    ent: "im_connection",
    con: "packages/server/src/im/social-callback.ts",
    wir: true,
    ui: "secret-ref",
  }),
  g("im.connections.*.callback.enabled", {
    t: "ZodBoolean",
    own: "entity",
    ent: "im_connection",
    cap: "runtime default false",
    con: "packages/server/src/im/callback-routes.ts",
    wir: true,
    ui: "toggle",
  }),
  g("im.connections.*.socket_mode.enabled", {
    t: "ZodBoolean",
    own: "entity",
    ent: "im_connection",
    cap: "slack_app only; default false; mutually exclusive with enabled HTTP callback",
    con: "packages/server/src/im/slack-socket-mode.ts",
    wir: true,
    ui: "toggle",
  }),
  g("im.connections.*.socket_mode.app_token", {
    t: "ZodString",
    own: "entity",
    ent: "im_connection",
    cap: "slack_app app-level token; sealed; mutually exclusive with app_token_env",
    con: "packages/server/src/im/slack-socket-mode.ts",
    wir: true,
    ui: "secret-value",
  }),
  g("im.connections.*.socket_mode.app_token_env", {
    t: "ZodString",
    own: "entity",
    ent: "im_connection",
    cap: "slack_app only; connections:write app-level token reference",
    con: "packages/server/src/im/slack-socket-mode.ts",
    wir: true,
    ui: "secret-ref",
  }),
  g("im.connections.*.callback.token", {
    t: "ZodString",
    own: "entity",
    ent: "im_connection",
    cap: "wecom kinds; mutually exclusive with token_env; sealed",
    con: "packages/core/src/config-secret-sealing.ts:sealConfigSecretLiterals + config-secret-policy.ts literal grants",
    wir: true,
    ui: "secret-value",
  }),
  g("im.connections.*.callback.token_env", {
    t: "ZodString",
    own: "entity",
    ent: "im_connection",
    cap: "wecom kinds; mutually exclusive with token",
    con: "packages/core/src/config-secret-policy.ts:collectConfigSecretReferences",
    wir: true,
    ui: "secret-ref",
  }),
  g("im.connections.*.callback.encoding_aes_key", {
    t: "ZodString",
    own: "entity",
    ent: "im_connection",
    cap: "wecom kinds; mutually exclusive with encoding_aes_key_env; sealed",
    con: "packages/core/src/config-secret-sealing.ts:sealConfigSecretLiterals + config-secret-policy.ts literal grants",
    wir: true,
    ui: "secret-value",
  }),
  g("im.connections.*.callback.encoding_aes_key_env", {
    t: "ZodString",
    own: "entity",
    ent: "im_connection",
    cap: "wecom kinds; mutually exclusive with encoding_aes_key",
    con: "packages/core/src/config-secret-policy.ts:collectConfigSecretReferences",
    wir: true,
    ui: "secret-ref",
  }),
  g("im.connections.*.callback.verification_token", {
    t: "ZodString",
    own: "entity",
    ent: "im_connection",
    cap: "feishu_app only; mutually exclusive with verification_token_env; sealed",
    con: "packages/core/src/config-secret-sealing.ts:sealConfigSecretLiterals + config-secret-policy.ts literal grants",
    wir: true,
    ui: "secret-value",
  }),
  g("im.connections.*.callback.verification_token_env", {
    t: "ZodString",
    own: "entity",
    ent: "im_connection",
    cap: "feishu_app only; mutually exclusive with verification_token",
    con: "packages/core/src/config-secret-policy.ts:collectConfigSecretReferences",
    wir: true,
    ui: "secret-ref",
  }),
  g("im.connections.*.callback.encrypt_key", {
    t: "ZodString",
    own: "entity",
    ent: "im_connection",
    cap: "feishu_app only; mutually exclusive with encrypt_key_env; sealed",
    con: "packages/core/src/config-secret-sealing.ts:sealConfigSecretLiterals + config-secret-policy.ts literal grants",
    wir: true,
    ui: "secret-value",
  }),
  g("im.connections.*.callback.encrypt_key_env", {
    t: "ZodString",
    own: "entity",
    ent: "im_connection",
    cap: "feishu_app only; mutually exclusive with encrypt_key",
    con: "packages/core/src/config-secret-policy.ts:collectConfigSecretReferences",
    wir: true,
    ui: "secret-ref",
  }),
  g("im.command_bindings.*.enabled", {
    t: "ZodBoolean",
    own: "entity",
    ent: "im_command_binding",
    cap: "runtime default false; review requires durable snapshot and worker",
    con: "packages/server/src/im/command-service.ts",
    wir: true,
    ui: "toggle",
  }),
  g("im.command_bindings.*.connection", {
    t: "ZodString",
    own: "entity",
    ent: "im_command_binding",
    cap: "named reference into im.connections; rename/delete protected at publish",
    con: "packages/core/src/config-source.ts:collectEntityReferences + packages/core/src/config-publish.ts available-set reference integrity",
    wir: true,
    ui: "select",
  }),
  g("im.command_bindings.*.actors[].type", {
    t: "ZodEnum",
    own: "entity",
    ent: "im_command_binding",
    cap: "exact principal; includes slack_user_id, discord_user_id, telegram_user_id; namespace inherited from connection",
    con: "packages/server/src/im/command-service.ts",
    wir: true,
    ui: "select",
  }),
  g("im.command_bindings.*.actors[].id", {
    t: "ZodString",
    own: "entity",
    ent: "im_command_binding",
    cap: "exact typed platform id; no fuzzy matching",
    con: "packages/server/src/im/command-service.ts",
    wir: true,
    ui: "text",
  }),
  g("im.command_bindings.*.actors[].kind", {
    t: "ZodLiteral",
    own: "entity",
    ent: "im_command_binding",
    cap: "matcher selector: conversation_users (social IM authenticated senders in explicit shared conversations) | any | wecom_department | wecom_tag | wecom_position | wecom_extattr | feishu_chat | feishu_department | feishu_job_title; absent = exact principal",
    con: "packages/server/src/im/command-service.ts:actorMatches",
    wir: true,
    ui: "select",
  }),
  g("im.command_bindings.*.actors[].expires_at", {
    t: "union",
    own: "entity",
    ent: "im_command_binding",
    cap: "RFC 3339 timestamp; expired matchers stop matching without config edits (temporary authorization)",
    wir: true,
    ui: "text",
  }),
  g("im.command_bindings.*.actors[].recursive", {
    t: "ZodBoolean",
    own: "entity",
    ent: "im_command_binding",
    cap: "wecom_department only; runtime default true — include child departments",
    wir: true,
    ui: "toggle",
  }),
  g("im.command_bindings.*.actors[].value", {
    t: "ZodString",
    own: "entity",
    ent: "im_command_binding",
    cap: "wecom_position / wecom_extattr / feishu_job_title comparison value",
    wir: true,
    ui: "text",
  }),
  g("im.command_bindings.*.actors[].name", {
    t: "ZodString",
    own: "entity",
    ent: "im_command_binding",
    cap: "wecom_extattr custom-field name",
    wir: true,
    ui: "text",
  }),
  g("im.command_bindings.*.actors[].chat_id", {
    t: "ZodString",
    own: "entity",
    ent: "im_command_binding",
    cap: "feishu_chat group chat id; membership queried from the platform API",
    wir: true,
    ui: "text",
  }),
  g("im.command_bindings.*.conversations[]", {
    t: "union",
    own: "entity",
    ent: "im_command_binding",
    cap: "app_direct | bot_direct | group(+id) | channel(+id); must match connection protocol",
    con: "packages/server/src/im/command-service.ts",
    wir: true,
    ui: "select",
  }),
  g("im.command_bindings.*.allow_all_repositories", {
    t: "ZodBoolean",
    own: "entity",
    ent: "im_command_binding",
    cap: "runtime default false; when true, repo aliases resolve beyond repositories against observed projects (exact workspace/repo match) for query and review commands",
    wir: true,
    ui: "toggle",
  }),
  g("im.command_bindings.*.commands", {
    t: "ZodEnum[]",
    own: "entity",
    ent: "im_command_binding",
    cap: "unique, Slack/Discord/Telegram allow help, chat-id, review, status, feedback",
    con: "packages/server/src/im/command-service.ts",
    wir: true,
    ui: "multiselect",
  }),
  g("im.command_bindings.*.repositories.*.workspace", {
    t: "ZodString",
    own: "entity",
    ent: "im_command_binding",
    cap: "repo-alias target; validated against routing/VCS scope at publish",
    con: "packages/core/src/config-source.ts:collectEntityReferences workspace references",
    wir: true,
    ui: "select",
  }),
  g("im.command_bindings.*.repositories.*.source_trigger", {
    t: "ZodString",
    own: "entity",
    ent: "im_command_binding",
    cap: "repo-alias target; validated against routing/VCS scope at publish",
    con: "packages/core/src/config-source.ts:collectEntityReferences trigger references",
    wir: true,
    ui: "select",
  }),
  g("im.command_bindings.*.repositories.*.repo_ref", {
    t: "ZodString",
    own: "entity",
    ent: "im_command_binding",
    cap: "repo-alias target; validated against routing/VCS scope at publish",
    con: "packages/server/src/im/manual-review-service.ts",
    wir: true,
    ui: "text",
  }),
  g("im.command_bindings.*.report_policy", {
    t: "ZodEnum",
    own: "entity",
    ent: "im_command_binding",
    cap: "workspace_routes only; runtime default",
    con: "packages/server/src/im/review-execution.ts",
    wir: true,
    ui: "select",
  }),
];

/**
 * Inventory lookup by canonical path. Presence in this map is the U24 gate:
 * a schema field without an entry fails the consistency test, and so does an
 * entry without a schema field (except managed passthrough/removed rows).
 */
export const CONFIG_FIELD_INVENTORY_BY_PATH: ReadonlyMap<
  string,
  ConfigFieldSpec
> = new Map(CONFIG_FIELD_INVENTORY.map((spec) => [spec.path, spec]));

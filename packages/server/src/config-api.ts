/**
 * Config admin API (architecture §3.16, P5). Mounted at `/api/admin/config`, guarded
 * by the admin Bearer session surface, and fully decoupled from the stats
 * store: admin auth plus a config store backend are the only prerequisites.
 *
 * Contract highlights:
 * - Reads are split for lazy loading: GET / returns the shell (head,
 *   fileDigest, collection counts, secret env presence); records, fields, and
 *   globals load per page via GET /collections/:kind, /fields?page=|prefix=,
 *   and /globals?prefix=. Every read response carries head+fileDigest so the
 *   client detects a head move mid-load. View construction is memoized per
 *   active revision (single-flight).
 * - Every write path goes through prepareConfigPublication/publishConfig:
 *   server-side Zod validation, file locks, capability checks, reference
 *   integrity, CAS commit, audit, and the runtime generation install hook.
 *   Nothing here trusts client-side validation.
 * - Field-level errors surface as `{ error: code, message, entity?, path? }`
 *   (A20); revision races surface as 409 revision_conflict (A10); a commit
 *   whose activation failed surfaces committed_activating, never a fake
 *   rollback (A12/H14).
 * - Responses, diffs, audits, and errors are scrubbed; environment variable
 *   references are names only — the API never returns or accepts env values
 *   (A05/A06).
 * - Request bodies are size-capped (A08) and strictly typed DTOs.
 */

import { Hono, type Context } from "hono";
import { z } from "zod";

import {
  CHANNEL_KINDS,
  CONFIG_BUILTIN_AGENT_FORMAT,
  CONFIG_ENTITY_COLLECTIONS,
  CONFIG_FIELD_INVENTORY,
  CONFIG_WORKSPACE_OVERRIDE_FORMAT,
  DEFAULT_REVIEW_ROUTING_SAMPLE_RATE, DEFAULT_BLIND_AUDIT_SAMPLE_RATE, DEFAULT_SPECIALIST_MAX_ROLES,
  DATABASE_ENTITY_COLLECTION_KEYS,
  DATABASE_KIND_COLLECTION,
  DATABASE_PRIORITY_PREFIXES,
  ConfigError,
  WORK_PATH_TEMPLATE_VARIABLES,
  assertNoConfigCredentialLiterals,
  buildConfigUiSpec,
  buildEffectiveConfigView,
  collectConfigSecretReferences,
  fieldViewEntryInScope,
  getPathValue,
  getConfigOperation,
  isConfigError,
  isMarkdownConfigMap,
  isPlainObject,
  minimumDatabaseFormatForChangeset,
  isMarkdownDatabaseCollection,
  mergeConfigSources,
  mergePiPackagePolicies,
  openConfigSecretLiterals,
  pageGlobalsFieldPaths,
  parseConfigPath,
  parseEffectiveConfig,
  piPackageNameSchema,
  prepareConfigPublication,
  prepareConfigRestore,
  previewConfigChangeset,
  previewConfigRoute,
  publishConfig,
  resolveAnalysisSelection,
  searxngCredentialNames,
  scrubText,
  SEALED_LITERAL_SECRET_FIELDS,
  validateDatabaseDocument,
  validateConfigNamespace,
  workspaceCompactionFields,
  workspaceSearxngFields,
  workspaceWebSearchCredentialProviderSchema,
  workspaceWebSearchFields,
  type AppConfig,
  type AppConfigInput,
  type ConfigChangesetOperation,
  type ConfigEntityCollection,
  type ConfigEntityKind,
  type ConfigFieldView,
  type ConfigHead,
  type ConfigRoutePreviewEvent,
  type ConfigSecretSealing,
  type ConfigStore,
  type ConfigUiOption,
  type ConfigUiSpec,
  type DatabaseConfigDocument,
  type MergedConfig,
  type PiPackageSelection,
} from "@aicr/core";
import { createAdminAuthMiddleware, type AdminAuthConfig, type AdminSessionStore } from "./admin-auth.js";
import { MODEL_PROVIDER_PRESETS } from "@aicr/llm";
import { listBuiltinTemplates } from "@aicr/outputs";
import type { RuntimeConfigManager } from "./runtime-config.js";
import { compileReviewApiTokenIndex } from "./review-api-auth.js";
import type { PiPackageAction } from "./pi-package-service.js";

/** Mirrors the config source cap: one MiB JSON bodies are already generous. */
const CONFIG_API_MAX_BODY_BYTES = 1024 * 1024;
const CONFIG_API_DEFAULT_LIMIT = 50;
const CONFIG_API_MAX_LIMIT = 200;

export interface ConfigApiOptions {
  readonly store: ConfigStore;
  readonly adminAuth: AdminAuthConfig;
  readonly sessionStore: AdminSessionStore;
  readonly namespace: string;
  /** Raw (legacy-converted) file document; may be empty when unknown. */
  readonly fileConfig: AppConfigInput;
  /** SHA-256 of the exact file bytes; empty when unknown. */
  readonly fileDigest: string;
  readonly formatVersion?: number | undefined;
  readonly piPackageStatus?: (selection: PiPackageSelection) => Promise<unknown>;
  readonly controlPiPackage?: (action: PiPackageAction, input: { readonly owner: string; readonly name: string; readonly expectedVersion: number;
    readonly operationId: string }) => Promise<"accepted" | "unavailable" | "changed">;
  /** Runtime generation installer; when absent, publishes skip local install. */
  readonly manager?: RuntimeConfigManager | undefined;
  readonly requireV2?: boolean;
  readonly validateEffective?: ((candidate: AppConfig) => void) | undefined;
  readonly envLookup?: ((name: string) => string | undefined) | undefined;
  readonly maxBodyBytes?: number | undefined;
  /**
   * Envelope encryption for literal credentials: publications are sealed
   * before they reach the store. Publishing literal credentials without it
   * fails closed with secrets_key_missing.
   */
  readonly secretSealing?: ConfigSecretSealing | undefined;
  /**
   * Built-in system-prompt assets surfaced read-only on the Prompts page
   * (the built-in base prompt, already frontmatter-stripped). Built-in
   * template documents are listed from @aicr/outputs directly.
   */
  readonly builtinPrompts?: readonly { readonly id: string; readonly name?: string | undefined; readonly document: string }[] | undefined;
  /** Same deployed built-in template directory used by output rendering. */
  readonly builtinTemplatesBaseDir?: string | undefined;
}

// ---------------------------------------------------------------------------
// DTOs (strict; prototype keys rejected at the boundary)
// ---------------------------------------------------------------------------

const PATH_TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PROTOTYPE_TOKENS = new Set(["__proto__", "prototype", "constructor"]);

const pathTokenSchema = z.string().min(1).max(128).refine(
  (token) => PATH_TOKEN_PATTERN.test(token) && !PROTOTYPE_TOKENS.has(token.toLowerCase()),
  { message: "path token must match [A-Za-z0-9][A-Za-z0-9._-]* and must not be a prototype key" },
);
const changesetPathSchema = z.array(z.string().min(1).max(214)).min(1).max(16).superRefine((path, context) => {
  const agentAt = path[0] === "agent" ? 0 : path[0] === "workspaces" && path[1] === "defaults" && path[2] === "agent"
    ? 2 : path[0] === "workspaces" && path[1] === "instances" && path[3] === "agent" ? 3 : -1;
  const packageAt = agentAt >= 0 && (path[agentAt + 1] === "packages" || path[agentAt + 1] === "plugins") ? agentAt + 2 : -1;
  for (const [index, token] of path.entries()) {
    if (!(index === packageAt ? piPackageNameSchema : pathTokenSchema).safeParse(token).success) {
      context.addIssue({ code: "custom", path: [index], message: "Invalid config path segment." });
    }
  }
});

const collectionSchema = z.enum(DATABASE_ENTITY_COLLECTION_KEYS);

const recordSchema = z.object({
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(128),
  enabled: z.boolean(),
  note: z.string().max(1024).optional(),
  value: z.unknown().refine(value => value !== undefined, "A value is required."),
}).strict();

const changesetOperationSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("create"), collection: collectionSchema, record: recordSchema }).strict(),
  z.object({
    op: z.literal("update"),
    collection: collectionSchema,
    recordId: z.string().min(1).max(128),
    value: z.unknown().refine(value => value !== undefined, "A value is required."),
    note: z.string().max(1024).optional(),
  }).strict(),
  z.object({ op: z.literal("delete"), collection: collectionSchema, recordId: z.string().min(1).max(128) }).strict(),
  z.object({
    op: z.literal("rename"),
    collection: collectionSchema,
    recordId: z.string().min(1).max(128),
    newName: z.string().min(1).max(128),
  }).strict(),
  z.object({
    op: z.literal("set-enabled"),
    collection: collectionSchema,
    recordId: z.string().min(1).max(128),
    enabled: z.boolean(),
  }).strict(),
  z.object({ op: z.literal("set"), path: changesetPathSchema, value: z.unknown().refine(value => value !== undefined, "A value is required.") }).strict(),
  z.object({ op: z.literal("unset"), path: changesetPathSchema }).strict(),
]);

const operationIdSchema = z.string().min(8).max(128);
// Legacy clients may still send this metadata. The server always uses the
// file it loaded, not the digest supplied by the client or the database head.
const legacyFileDigestSchema = z.string().optional();

const changesetRequestSchema = z.object({
  baseRevision: z.number().int().safe().positive().nullable(),
  fileDigest: legacyFileDigestSchema,
  operationId: operationIdSchema,
  operations: z.array(changesetOperationSchema).min(1).max(200),
}).strict();

const validateRequestSchema = z.object({
  fileDigest: legacyFileDigestSchema,
  operations: z.array(changesetOperationSchema).min(1).max(200),
}).strict();

const restoreRequestSchema = z.object({
  baseRevision: z.number().int().safe().positive().nullable(),
  fileDigest: legacyFileDigestSchema,
  operationId: operationIdSchema,
}).strict();

const routePreviewEventSchema: z.ZodType<ConfigRoutePreviewEvent> = z.object({
  triggerName: z.string().min(1).max(128),
  targetKind: z.enum(["pull_request", "push", "commit", "issue", "manual", "scheduled"]),
  repoRef: z.string().min(1).max(512).optional(),
  branch: z.string().min(1).max(512).optional(),
  ref: z.string().min(1).max(512).optional(),
  baseBranch: z.string().min(1).max(512).optional(),
  headBranch: z.string().min(1).max(512).optional(),
  defaultBranch: z.string().min(1).max(512).optional(),
  providerFields: z.record(z.string(), z.string().max(4096).nullable()).optional(),
}).strict();

const previewRouteRequestSchema = z.object({
  event: routePreviewEventSchema,
  draft: changesetRequestSchema.omit({ operationId: true }).optional(),
}).strict();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type JsonBodyResult<T> =
  | {
      readonly ok: true;
      readonly value: T;
    }
  | {
      readonly ok: false;
      readonly response: Response;
    };

async function readJsonBody<T>(c: Context, schema: z.ZodType<T>, maxBodyBytes: number): Promise<JsonBodyResult<T>> {
  const contentLength = Number(c.req.header("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > maxBodyBytes) {
    return { ok: false, response: c.json({ error: "request_too_large", message: `Request body exceeds ${maxBodyBytes} bytes.` }, 413) };
  }
  let parsed: unknown;
  const reader = c.req.raw.body?.getReader();
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBodyBytes) {
          void reader.cancel().catch(() => {});
          return { ok: false, response: c.json({ error: "request_too_large", message: "Request body exceeds the byte limit." }, 413) };
        }
        chunks.push(value);
      }
    }
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    assertJsonShape(parsed);
  } catch (error) {
    if (isConfigError(error)) return { ok: false, response: configErrorResponse(c, error) };
    return { ok: false, response: c.json({ error: "invalid_request", message: "Request body must be valid JSON." }, 400) };
  } finally {
    reader?.releaseLock();
  }
  const result = schema.safeParse(parsed);
  if (!result.success) {
    return {
      ok: false,
      response: c.json({
        error: "invalid_request",
        message: "Request body failed DTO validation.",
        issues: result.error.issues.map((issue) => ({ path: issue.path.map(String), message: "Invalid field value." })),
      }, 400),
    };
  }
  return { ok: true, value: result.data };
}

function assertJsonShape(value: unknown, depth = 0): void {
  if (depth > 64) throw new ConfigError("config_path_invalid", "JSON nesting exceeds 64 levels.");
  if (value === null || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    if (PROTOTYPE_TOKENS.has(key.toLowerCase())) throw new ConfigError("prototype_key", "Prototype keys are not allowed.");
    assertJsonShape(child, depth + 1);
  }
}

/** New writes store credential references; legacy literal values remain readable only through redaction. */
function assertNoInlineCredentials(value: unknown): void {
  const withoutBody = (record: unknown): unknown => record !== null && typeof record === "object" && !Array.isArray(record)
    && typeof (record as Record<string, unknown>).value === "string" ? { ...record, value: undefined } : record;
  // Only known document operation/record bodies are display text. All other
  // request data retains the credential and placeholder checks.
  let checked = value;
  if (Array.isArray(value)) {
    checked = value.map((operation) => {
      if (operation?.collection !== "templates" && operation?.collection !== "prompts") return operation;
      if (operation.op === "create") return { ...operation, record: withoutBody(operation.record) };
      return operation.op === "update" ? withoutBody(operation) : operation;
    });
  } else if (value !== null && typeof value === "object" && "entities" in value) {
    const entities = value.entities as Record<string, unknown> | undefined;
    if (entities !== undefined) checked = { ...value, entities: Object.fromEntries(Object.entries(entities).map(([collection, records]) => [collection,
      (collection === "templates" || collection === "prompts") && records !== null && typeof records === "object"
        ? Object.fromEntries(Object.entries(records).map(([id, record]) => [id, withoutBody(record)])) : records,
    ])) };
  }
  const visit = (entry: unknown): void => {
    if (typeof entry === "string" && /<redacted>|%3credacted%3e/iu.test(entry)) {
      throw new ConfigError("invalid_field_type", "Replace or clear redacted values before saving; placeholders cannot be persisted.");
    }
    if (entry !== null && typeof entry === "object") Object.values(entry).forEach(visit);
  };
  visit(checked);
  assertNoConfigCredentialLiterals(checked);
}

function scrubMessage(message: string): string {
  return scrubText(message).text;
}

function configErrorResponse(c: Context, error: unknown): Response {
  if (error instanceof z.ZodError) {
    return c.json({
      error: "invalid_request",
      message: "DTO validation failed.",
      issues: error.issues.map((issue) => ({ path: issue.path.map(String), message: "Invalid field value." })),
    }, 400);
  }
  if (isConfigError(error)) {
    return c.json({
      error: error.code,
      code: error.code,
      message: error.code === "store_unavailable" ? "Configuration store is unavailable." : scrubMessage(error.message),
      ...(error.path !== undefined ? { path: error.path } : {}),
      ...(error.entity !== undefined ? { entity: error.entity } : {}),
    }, error.code === "store_unavailable" ? 503 : error.code === "entity_not_found" ? 404 : 400);
  }
  return c.json({ error: "internal_error", message: "Configuration operation failed." }, 500);
}

function limitOf(c: Context): number {
  const query = c.req.query("limit");
  if (query === undefined) return CONFIG_API_DEFAULT_LIMIT;
  const raw = Number(query);
  if (!Number.isSafeInteger(raw) || raw < 1) throw new ConfigError("invalid_field_type", "limit must be a positive integer.");
  return Math.min(raw, CONFIG_API_MAX_LIMIT);
}

const SENSITIVE_NAME_SUFFIX_FREE = /(api[_-]?key|token|secret|password|credential)/i;

/** Query keys whose values are credentials even under an innocuous field name
 * (superset of the write policy in assertNoConfigCredentialLiterals). */
const SENSITIVE_URL_QUERY_KEY = /(token|api[_-]?key|secret|password|credential|sig|signature|auth|(^|[-_])key([-_]|$))/i;

/**
 * Registered literal credential fields the name regex misses (architecture
 * §3.15 literal secrets). Their values are sealed at rest; read APIs never
 * expose even the ciphertext.
 */
const SENSITIVE_EXACT_KEYS: ReadonlySet<string> = new Set([
  ...SEALED_LITERAL_SECRET_FIELDS,
  "password_hash",
]);

function isSensitiveKey(key: string): boolean {
  return (SENSITIVE_NAME_SUFFIX_FREE.test(key) || SENSITIVE_EXACT_KEYS.has(key)
    || /^(authorization|proxy-authorization|cookie|set-cookie|headers)$/i.test(key)) && !key.endsWith("_env");
}

const reviewApiTokenViewFields = ["id", "principal", "scopes", "secret_env", "expires_at", "repo_refs", "workspaces"] as const;

function redactReviewApiToken(token: unknown): unknown {
  if (!isPlainObject(token)) return "<redacted>";
  const view: Record<string, unknown> = {};
  for (const key of reviewApiTokenViewFields) {
    const value = token[key];
    if (typeof value === "string" || (Array.isArray(value) && value.every(item => typeof item === "string"))) {
      view[key] = redactDeep(value);
    }
  }
  if (Object.hasOwn(token, "secret")) view.secret = "<redacted>";
  return view;
}

/**
 * Deep response redaction (A05): config surfaces carry env var *names* by
 * contract, but passthrough values could hold literal credentials. Keys that
 * name secrets (without the `_env` reference suffix) have their values
 * replaced; hashes/ids/urls survive because they do not match the name rule.
 */
function redactDeep(value: unknown, ancestors: readonly string[] = []): unknown {
  if (Array.isArray(value)) return value.map((entry) => redactDeep(entry, ancestors));
  if (typeof value === "string") {
    // URL userinfo and credential-named query parameters are secrets even
    // when the surrounding key is merely base_url/url. Non-credential query
    // values (tenant, api-version, …) stay visible so the redacted view
    // round-trips through the editor without a save trap.
    try {
      const url = new URL(value);
      if (url.username) url.username = "<redacted>";
      if (url.password) url.password = "<redacted>";
      for (const key of new Set(url.searchParams.keys())) {
        if (SENSITIVE_URL_QUERY_KEY.test(key)) url.searchParams.set(key, "<redacted>");
      }
      if (url.hash) url.hash = "<redacted>";
      return scrubMessage(url.toString());
    } catch { return scrubMessage(value); }
  }
  if (value === null || typeof value !== "object") return value;
  if (isMarkdownConfigMap(ancestors)) {
    // Template/prompt documents are display text keyed by user-chosen ids; a
    // document id colliding with a sensitive key name (e.g. "token") must not
    // redact the body (mirrors the sealing exemption).
    return value;
  }
  const credentialMap = ancestors.at(-1) === "credentials" && ancestors.includes("web_search");
  const databasePath = ancestors[0] === "document" ? ancestors.slice(1) : ancestors;
  const documentCollection = isMarkdownDatabaseCollection(databasePath);
  const documentRecord = databasePath.length === 3 && isMarkdownDatabaseCollection(databasePath.slice(0, 2));
  const viewDocument = ancestors.length === 3 && ancestors[0] === "collections" && ancestors[2] === "records"
    && (ancestors[1] === "template" || ancestors[1] === "prompt");
  const previewDocument = ancestors.length === 1 && ancestors[0] === "affected"
    && ((value as Record<string, unknown>).kind === "templates" || (value as Record<string, unknown>).kind === "prompts");
  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (PROTOTYPE_TOKENS.has(key.toLowerCase())) continue;
    if (typeof entry === "string" && ((key === "value" && (documentRecord || viewDocument || previewDocument))
      || (key === "effectiveValue" && viewDocument))) {
      output[key] = entry;
      continue;
    }
    if (documentCollection) {
      output[key] = redactDeep(entry, [...ancestors, key]);
      continue;
    }
    if (key === "credentials" && ancestors.includes("web_search")) {
      output[key] = redactDeep(entry, [...ancestors, key]);
      continue;
    }
    if (key === "tokens" && Array.isArray(entry) && ["review_api", "reviewApiOverride"].includes(ancestors.at(-1) ?? "")) {
      output[key] = entry.map(redactReviewApiToken);
      continue;
    }
    // web_search credentials { value } literals mask like any other secret;
    // plain string entries are env var names and stay visible.
    if (credentialMap && entry !== null && typeof entry === "object" && !Array.isArray(entry)
        && typeof (entry as Record<string, unknown>).value === "string") {
      output[key] = { ...(entry as Record<string, unknown>), value: "<redacted>" };
      continue;
    }
    if (isSensitiveKey(key) && typeof entry !== "number" && typeof entry !== "boolean") {
      output[key] = "<redacted>";
    } else {
      output[key] = redactDeep(entry, [...ancestors, key]);
    }
  }
  return output;
}

/**
 * Fields-view redaction (A05): redactDeep matches on object keys, but field
 * values sit under `effectiveValue`/`value`, so sensitivity is derived from
 * the config path segments instead — any secret-named segment (without the
 * `_env` reference suffix) masks the whole subtree value, mirroring
 * redactDeep's key rule. Numbers/booleans survive, as in redactDeep.
 */
function redactFieldsView(fields: readonly ConfigFieldView[]): readonly ConfigFieldView[] {
  return fields.map((field) => {
    const segments = parseConfigPath(field.path);
    // Template/prompt document leaves are display text even when the document
    // id matches a sensitive key name (sealing exemption parity).
    if (segments.length === 3 && isMarkdownConfigMap(segments.slice(0, 2))) {
      return field;
    }
    const sensitive = segments.some((segment) => isSensitiveKey(segment) && !(segment === "credentials" && segments.includes("web_search")))
      || (segments.at(-1) === "value" && segments.at(-2) !== undefined
        && segments.includes("credentials") && segments.includes("web_search"));
    if (!sensitive) return redactDeep(field) as ConfigFieldView;
    const mask = (value: unknown): unknown =>
      typeof value === "number" || typeof value === "boolean" ? value : "<redacted>";
    return {
      ...field,
      effectiveValue: mask(field.effectiveValue),
      overriddenValues: field.overriddenValues.map((entry) => ({ ...entry, value: mask(entry.value) })),
    };
  });
}

function revisionMetadata(revision: {
  readonly namespace: string;
  readonly revision: number;
  readonly parentRevision: number | null;
  readonly formatVersion: number;
  readonly contentHash: string;
  readonly fileDigest: string | null;
  readonly createdAt: number;
  readonly actor: string;
  readonly operationId: string;
}): Record<string, unknown> {
  return {
    namespace: revision.namespace,
    revision: revision.revision,
    parentRevision: revision.parentRevision,
    formatVersion: revision.formatVersion,
    contentHash: revision.contentHash,
    fileDigest: revision.fileDigest,
    createdAt: new Date(revision.createdAt).toISOString(),
    actor: revision.actor,
    operationId: revision.operationId,
  };
}

// ---------------------------------------------------------------------------
// Effective config loading (memoized per head revision; all read endpoints
// share one load so a burst of subresource requests never re-merges)
// ---------------------------------------------------------------------------

interface LoadedConfigView {
  readonly head: ConfigHead | null;
  readonly database: DatabaseConfigDocument;
  readonly merged: MergedConfig;
  readonly effective: ReturnType<typeof parseEffectiveConfig>;
  fields?: readonly ConfigFieldView[];
  /** Per-kind record lists built on first use; records are redacted per response. */
  readonly recordsByKind: Map<ConfigEntityKind, Record<string, unknown>[]>;
  /** Effective config minus entity collections; built on first use. */
  globals?: Record<string, unknown>;
}

type ViewLoader = () => Promise<LoadedConfigView>;

async function loadConfigView(options: ConfigApiOptions, head: ConfigHead | null): Promise<LoadedConfigView> {
  const record = head === null ? null : await options.store.readRevision(options.namespace, head.activeRevision);
  if (head !== null && record === null) throw new ConfigError("entity_not_found", "The active configuration revision is unreadable.");
  const database = record ? validateDatabaseDocument(record.document, record.formatVersion) : {};
  const formatVersion = record?.formatVersion ?? options.formatVersion ?? 2;
  const merged = mergeConfigSources({ file: options.fileConfig, database, formatVersion });
  const effective = parseEffectiveConfig(merged.document, options.formatVersion ?? 2);
  return { head, database, merged, effective, recordsByKind: new Map() };
}

/**
 * Single-slot loader memo keyed by the active revision: the head read is
 * cheap, the merge/parse/fields build runs once per revision and concurrent
 * requests share the in-flight promise. Rejections are never cached.
 */
function createViewLoader(options: ConfigApiOptions): ViewLoader {
  let memo: { readonly revision: number | null; readonly promise: Promise<LoadedConfigView> } | null = null;
  return async () => {
    const head = await options.store.readHead(options.namespace);
    const revision = head?.activeRevision ?? null;
    if (memo !== null && memo.revision === revision) return memo.promise;
    const promise = loadConfigView(options, head);
    memo = { revision, promise };
    promise.catch(() => {
      if (memo?.promise === promise) memo = null;
    });
    return promise;
  };
}

function collectionRecordsOf(view: LoadedConfigView, options: ConfigApiOptions, collection: ConfigEntityCollection): Record<string, unknown>[] {
  const cached = view.recordsByKind.get(collection.kind);
  if (cached !== undefined) return cached;
  const valueAt = (source: unknown, name: string): unknown => {
    let value: unknown = source;
    for (const segment of collection.path) value = value !== null && typeof value === "object" ? (value as Record<string, unknown>)[segment] : undefined;
    return Array.isArray(value)
      ? value.find((entry: Record<string, unknown>) => entry[collection.idField ?? "id"] === name)
      : value !== null && typeof value === "object" ? (value as Record<string, unknown>)[name] : undefined;
  };
  const fileNames = entityIdsAtPath(options.fileConfig, collection.path, collection.idField);
  const searchOverrides = (name: string) => {
    const selected = resolveAnalysisSelection(view.effective, name).agent?.web_search;
    const stored = view.database.workspaceOverrides?.[name]?.web_search;
    const filePath = ["workspaces", "instances", name, "agent", "web_search"];
    const supportsSearxng = (options.formatVersion ?? 2) >= CONFIG_BUILTIN_AGENT_FORMAT;
    return {
      settings: [
        ...Object.keys(workspaceWebSearchFields).map((nameKey) => {
          const key = nameKey as keyof typeof workspaceWebSearchFields;
          return { key, value: selected?.[key], fileValue: getPathValue(options.fileConfig, [...filePath, key]),
            overridden: stored?.[key] !== undefined };
        }),
        ...(supportsSearxng ? Object.keys(workspaceSearxngFields).map(nameKey => {
          const key = nameKey as keyof typeof workspaceSearxngFields;
          return { key, section: "searxng", value: selected?.searxng?.[key],
            fileValue: getPathValue(options.fileConfig, [...filePath, "searxng", key]),
            overridden: stored?.searxng?.[key] !== undefined };
        }) : []),
      ],
      keys: workspaceWebSearchCredentialProviderSchema.options.filter(provider =>
        supportsSearxng || !searxngCredentialNames.some(name => name === provider)).map(provider => {
        const value = selected?.credentials[provider];
        const localFile = getPathValue(options.fileConfig, [...filePath, "credentials", provider]);
        return {
          provider,
          mode: value === undefined ? "unset" : typeof value === "string" ? "env" : "literal",
          ...(typeof value === "string" ? { envName: value } : {}),
          file: localFile !== undefined,
          overridden: stored?.credentials?.[provider] !== undefined,
        };
      }),
    };
  };
  const records = [
    ...fileNames.map((name) => ({ id: name, name, source: "file", readonly: true, enabled: true,
      value: valueAt(options.fileConfig, name), effectiveValue: valueAt(view.effective, name), shadowedByFile: false,
      ...(collection.kind === "workspace" && (options.formatVersion ?? 2) >= CONFIG_WORKSPACE_OVERRIDE_FORMAT ? {
        searchOverrides: searchOverrides(name),
        compactionOverrides: Object.keys(workspaceCompactionFields).filter(nameKey =>
          nameKey !== "trigger_tokens" || (options.formatVersion ?? 2) > CONFIG_WORKSPACE_OVERRIDE_FORMAT,
        ).map((nameKey) => {
          const key = nameKey as keyof typeof workspaceCompactionFields;
          const local = view.effective.workspaces.instances[name]?.agent?.context_compaction?.[key];
          const inherited = view.effective.workspaces.defaults.agent?.context_compaction?.[key]
            ?? view.effective.agent.context_compaction[key];
          const override = view.database.workspaceOverrides?.[name]?.[key];
          return { key, value: local ?? inherited,
            fileValue: getPathValue(options.fileConfig, ["workspaces", "instances", name, "agent", "context_compaction", key]),
            overridden: override !== undefined };
        }),
      } : {}),
      ...(collection.kind === "workspace" && (options.formatVersion ?? 2) >= CONFIG_BUILTIN_AGENT_FORMAT ? {
        reviewRoutingOverrides: (() => {
          const selected = resolveAnalysisSelection(view.effective, name).reviewRouting;
          const stored = view.database.workspaceOverrides?.[name]?.review?.routing;
          const fields = ["enabled", "strategy_name", "orchestration.strategy_name",
            "classifier_model_chain", "simple_model_chain", "complex_model_chain",
            "evaluation.enabled", "evaluation.sample_rate", "evaluation.simple_shadow_rate", "evaluation.complex_simple_replay_rate",
            "evaluation.min_effective_samples_per_tier", "evaluation.shadow_daily_budget_usd", "evaluation.shadow_max_concurrency",
            "evaluation.candidate_daily_budget_usd", "evaluation.specialist_daily_budget_usd", "evaluation.specialist_extended", "evaluation.specialist_max_roles",
            "evaluation.specialist_timeout_seconds", "evaluation.specialist_max_attempts",
            "evaluation.blind_audit_model_chain", "evaluation.blind_audit_enabled", "evaluation.blind_audit_sample_rate", "evaluation.blind_audit_daily_budget_usd",
            "evaluation.specialist_data_paths", "evaluation.candidate_context_enabled"];
          return {
            modelGroups: Object.entries(view.effective.llm.model_chain).filter(([, entries]) => entries.length > 0).map(([group]) => group),
            fields: fields.map(key => {
              const path = key.split(".");
              const sampleRate = key === "evaluation.blind_audit_sample_rate" ? DEFAULT_BLIND_AUDIT_SAMPLE_RATE : key === "evaluation.sample_rate" || key === "evaluation.simple_shadow_rate"
                ? selected.evaluation?.sample_rate ?? DEFAULT_REVIEW_ROUTING_SAMPLE_RATE : undefined;
              // The editor owns only this layer's additions. Never copy inherited paths into an override.
              const layer = key === "evaluation.specialist_data_paths"
                ? view.effective.workspaces.instances[name]?.review?.routing : selected;
              return { key, value: getPathValue(layer, path) ??
                (key === "evaluation.specialist_max_roles" ? DEFAULT_SPECIALIST_MAX_ROLES : sampleRate),
                fileValue: getPathValue(options.fileConfig, ["workspaces", "instances", name, "review", "routing", ...path]),
                overridden: getPathValue(stored, path) !== undefined };
            }),
          };
        })(),
        reviewApiOverride: {
          tokens: view.effective.workspaces.instances[name]?.review_api?.tokens ?? [],
          overridden: view.database.workspaceOverrides?.[name]?.review_api?.tokens !== undefined,
          branches: Object.entries(view.effective.workspaces.instances[name]?.review_api?.branches ?? {}),
          branchesOverridden: view.database.workspaceOverrides?.[name]?.review_api?.branches !== undefined,
        },
      } : {}),
    })),
    ...Object.values(view.database.entities?.[DATABASE_KIND_COLLECTION[collection.kind]] ?? {}).map((record) => ({
      ...record, source: "database", readonly: false, shadowedByFile: fileNames.includes(record.name),
      effectiveValue: valueAt(view.effective, record.name),
      ...(collection.kind === "workspace" && (options.formatVersion ?? 2) >= CONFIG_BUILTIN_AGENT_FORMAT ? {
        reviewApiOverride: {
          tokens: view.effective.workspaces.instances[record.name]?.review_api?.tokens ?? [],
          overridden: getPathValue(record.value, ["review_api", "tokens"]) !== undefined,
          branches: Object.entries(view.effective.workspaces.instances[record.name]?.review_api?.branches ?? {}),
          branchesOverridden: getPathValue(record.value, ["review_api", "branches"]) !== undefined,
        },
      } : {}),
    })),
  ];
  view.recordsByKind.set(collection.kind, records);
  return records;
}

/** Effective config minus entity collections (the globals half of the old full view). */
function globalsOf(view: LoadedConfigView, options: ConfigApiOptions): Record<string, unknown> {
  if (view.globals !== undefined) return view.globals;
  const globals = structuredClone(view.effective) as Record<string, unknown>;
  for (const collection of Object.values(CONFIG_ENTITY_COLLECTIONS)) {
    if (collection.since > (options.formatVersion ?? 2)) continue;
    let parent: Record<string, unknown> | undefined = globals;
    for (const segment of collection.path.slice(0, -1)) parent = parent?.[segment] as Record<string, unknown> | undefined;
    if (parent) delete parent[collection.path.at(-1)!];
  }
  // Redact before selecting a subtree: a credential leaf or a child of a
  // secret-named object must retain the protection of its complete ancestry.
  view.globals = redactDeep(globals) as Record<string, unknown>;
  return view.globals;
}

/** Dotted prefix query → validated token array (null on malformed/empty input). */
function parsePrefixQuery(raw: string): string[] | null {
  let tokens: readonly string[];
  try {
    tokens = parseConfigPath(raw);
  } catch {
    return null;
  }
  return tokens.length === 0 ? null : [...tokens];
}

function offsetOf(c: Context): number {
  const offset = Number(c.req.query("offset") ?? "0");
  if (!Number.isSafeInteger(offset) || offset < 0) throw new ConfigError("invalid_field_type", "offset must be a nonnegative integer.");
  return offset;
}

function secretEnvStatus(config: unknown, envLookup: ((name: string) => string | undefined) | undefined, file: AppConfigInput): { name: string; present: boolean }[] {
  const allowed = new Set([...collectConfigSecretReferences(file).map(reference => reference.env),
    ...((file.config_sources as { secret_refs?: readonly { env: string }[] } | undefined)?.secret_refs ?? []).map(reference => reference.env)]);
  const names = new Set<string>();
  const visit = (value: unknown, path: readonly string[] = []): void => {
    if (isMarkdownConfigMap(path)) return;
    if (Array.isArray(value)) {
      value.forEach(entry => visit(entry, path));
      return;
    }
    if (value === null || typeof value !== "object") return;
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (key.endsWith("_env") && typeof entry === "string" && entry.length > 0) {
        if (allowed.has(entry)) names.add(entry);
      }
      visit(entry, [...path, key]);
    }
  };
  visit(config);
  for (const reference of collectConfigSecretReferences(config)) if (allowed.has(reference.env)) names.add(reference.env);
  if (envLookup === undefined) {
    return [...names].sort().map((name) => ({ name, present: false }));
  }
  return [...names].sort().map((name) => ({ name, present: envLookup(name) !== undefined }));
}


/** Config-shaped overlay lookup: entity ids at a schema path (bounded). */
function entityIdsAtPath(overlay: unknown, path: readonly string[], idField: string | null): string[] {
  let current: unknown = overlay;
  for (const segment of path) {
    if (current === null || typeof current !== "object") return [];
    current = (current as Record<string, unknown>)[segment];
  }
  if (Array.isArray(current)) {
    return current
      .map((entry) => (entry !== null && typeof entry === "object" ? (entry as Record<string, unknown>)[idField ?? "id"] : undefined))
      .filter((value): value is string => typeof value === "string");
  }
  if (current !== null && typeof current === "object") {
    return Object.keys(current as Record<string, unknown>);
  }
  return [];
}

// ---------------------------------------------------------------------------
// Options sources (GET /options/:source, architecture §3.16)
// ---------------------------------------------------------------------------

/** Lazily built UI spec: derived from the inventory, never per-request. */
let cachedConfigUiSpec: ConfigUiSpec | undefined;
let cachedV2ConfigUiSpec: ConfigUiSpec | undefined;

function configUiSpec(requireV2: boolean | undefined): ConfigUiSpec {
  cachedConfigUiSpec ??= buildConfigUiSpec();
  if (!requireV2) return cachedConfigUiSpec;
  cachedV2ConfigUiSpec ??= {
    ...cachedConfigUiSpec,
    pages: cachedConfigUiSpec.pages.map((page) => ({ ...page,
      sections: page.sections.map((section) => ({ ...section,
        fields: section.fields.map((field) => {
          const path = field.path.slice(-2).join(".");
          if (path === "orchestration.mode") {
            return { ...field, options: field.options?.filter((choice) => choice.value === "execute") ?? [] };
          }
          return field;
        }),
      })).filter((section) => section.fields.length > 0),
    })),
  };
  return cachedV2ConfigUiSpec;
}

/**
 * Entity id options: file entities plus every database record. Disabled
 * database records stay selectable-but-flagged so editors can reference an
 * entity before re-enabling it; records shadowed by a file entity are
 * effective, hence not disabled.
 */
async function entityOptions(options: ConfigApiOptions, kind: ConfigEntityKind, loadView: ViewLoader): Promise<ConfigUiOption[]> {
  const collection = CONFIG_ENTITY_COLLECTIONS[kind];
  const { database } = await loadView();
  const fileIds = entityIdsAtPath(options.fileConfig, collection.path, collection.idField);
  const byId = new Map<string, ConfigUiOption>();
  for (const id of fileIds) byId.set(id, { value: id, label: id });
  for (const record of Object.values(database.entities?.[DATABASE_KIND_COLLECTION[kind]] ?? {})) {
    byId.set(record.name, {
      value: record.name,
      label: record.name,
      ...(!record.enabled && !fileIds.includes(record.name) ? { disabled: true } : {}),
    });
  }
  return [...byId.values()].sort((left, right) => left.value.localeCompare(right.value));
}

/** Secret env options carry names only; absent envs are disabled, never valued (A05/A06). */
async function secretEnvOptions(options: ConfigApiOptions): Promise<ConfigUiOption[]> {
  const names = new Set(collectConfigSecretReferences(options.fileConfig).map(reference => reference.env));
  for (const reference of (options.fileConfig.config_sources as { secret_refs?: readonly { env: string }[] } | undefined)?.secret_refs ?? []) names.add(reference.env);
  return [...names].sort().map(name => ({ value: name, label: name,
    ...(options.envLookup?.(name) === undefined ? { disabled: true } : {}) }));
}

function pathTemplateVariableOptions(): ConfigUiOption[] {
  return WORK_PATH_TEMPLATE_VARIABLES.map((entry) => ({
    value: entry.path,
    label: entry.availability === "extracted" ? entry.path : `${entry.path} (${entry.availability})`,
    ...(entry.availability !== "extracted" ? { disabled: true } : {
      insertText: entry.nullable ? `{{segment (default ${entry.path} "unknown")}}` : `{{segment ${entry.path}}}`,
    }),
  }));
}

const CONFIG_OPTIONS_SOURCES: Readonly<Record<string, (options: ConfigApiOptions, loadView: ViewLoader) => Promise<ConfigUiOption[]> | ConfigUiOption[]>> = {
  providers: (options, loadView) => entityOptions(options, "provider", loadView),
  model_groups: (options, loadView) => entityOptions(options, "model_group", loadView),
  triggers: (options, loadView) => entityOptions(options, "trigger", loadView),
  channels: (options, loadView) => entityOptions(options, "channel", loadView),
  workspaces: (options, loadView) => entityOptions(options, "workspace", loadView),
  templates: (options, loadView) => entityOptions(options, "template", loadView),
  prompts: (options, loadView) => entityOptions(options, "prompt", loadView),
  im_connections: (options, loadView) => entityOptions(options, "im_connection", loadView),
  secret_envs: (options) => secretEnvOptions(options),
  path_template_variables: () => pathTemplateVariableOptions(),
};

// ---------------------------------------------------------------------------
// API factory
// ---------------------------------------------------------------------------

export function createConfigApi(options: ConfigApiOptions): Hono {
  const validateEffective = (candidate: AppConfig) => {
    options.validateEffective?.(candidate);
    if (candidate.review_api?.enabled !== true) return;
    const opened = options.secretSealing ? openConfigSecretLiterals(candidate, options.secretSealing) : candidate;
    compileReviewApiTokenIndex(opened, options.namespace, options.envLookup);
  };
  validateConfigNamespace(options.namespace);
  const maxBodyBytes = options.maxBodyBytes ?? CONFIG_API_MAX_BODY_BYTES;
  const authMiddleware = createAdminAuthMiddleware({
    config: options.adminAuth,
    sessions: options.sessionStore,
  });
  const app = new Hono();
  app.use("*", authMiddleware);
  app.use("*", async (c, next) => {
    if (!["GET", "HEAD", "OPTIONS"].includes(c.req.method)) {
      // CSRF guard: reject cross-site fetches outright, and when an Origin
      // header is present require its host to match the request Host header.
      // The Host header (not c.req.url) is the reliable reference: the server
      // fabricates req.url from its bind address, which need not carry the
      // port the browser actually dialed.
      const origin = c.req.header("origin");
      let originHost: string | undefined;
      if (origin !== undefined) {
        try {
          originHost = new URL(origin).host;
        } catch {
          originHost = undefined;
        }
      }
      // Host header first (browsers always send one); fall back to the
      // request URL host for non-browser/test contexts that omit it.
      let requestHost = c.req.header("host");
      if (requestHost === undefined) {
        try {
          requestHost = new URL(c.req.url).host;
        } catch {
          requestHost = undefined;
        }
      }
      if (
        c.req.header("sec-fetch-site") === "cross-site"
        || (origin !== undefined && (originHost === undefined || requestHost === undefined || originHost !== requestHost))
      ) {
        return c.json({ error: "forbidden_origin", message: "Cross-origin configuration writes are not allowed." }, 403);
      }
    }
    await next();
  });

  const loadView = createViewLoader(options);

  // ------------------------------------------------------------------ GET /
  // Shell: head/fileDigest/namespace, per-collection counts, secret env
  // presence. Records, fields, and globals load lazily per page via the
  // subresource endpoints below; every response carries head+fileDigest so
  // the client can detect a head move mid-load.
  app.get("/", async (c) => {
    try {
      const view = await loadView();
      const collections: Record<string, unknown> = {};
      for (const collection of Object.values(CONFIG_ENTITY_COLLECTIONS)) {
        if (collection.since > (options.formatVersion ?? 2)) continue;
        collections[collection.kind] = { count: entityIdsAtPath(options.fileConfig, collection.path, collection.idField).length
          + Object.keys(view.database.entities?.[DATABASE_KIND_COLLECTION[collection.kind]] ?? {}).length };
      }
      return c.json({
        ...redactDeep({ namespace: options.namespace, head: view.head,
          configSnapshotId: options.manager?.status().snapshotId ?? null,
          fileDigest: options.fileDigest, provenance: Object.fromEntries(view.merged.provenance),
          collections }) as Record<string, unknown>,
        secretEnvs: secretEnvStatus(view.effective, options.envLookup, options.fileConfig),
      });
    } catch (error) {
      return configErrorResponse(c, error);
    }
  });

  // ----------------------------------------------- GET /collections/:kind
  // One entity collection, paginated. The collections/kind/records nesting is
  // contractual: redactDeep exempts template/prompt document bodies only at
  // that exact ancestry.
  app.get("/collections/:kind", async (c) => {
    try {
      const kindParam = c.req.param("kind");
      if (!Object.hasOwn(CONFIG_ENTITY_COLLECTIONS, kindParam)) {
        return c.json({ error: "invalid_request", message: `Unknown collection kind "${kindParam}".` }, 400);
      }
      const collection = CONFIG_ENTITY_COLLECTIONS[kindParam as ConfigEntityKind];
      if (collection.since > (options.formatVersion ?? 2)) {
        return c.json({ error: "invalid_request", message: `Collection "${kindParam}" requires config format version ${collection.since}.` }, 400);
      }
      const view = await loadView();
      const limit = limitOf(c);
      const offset = offsetOf(c);
      const records = collectionRecordsOf(view, options, collection);
      return c.json(redactDeep({
        namespace: options.namespace, head: view.head, fileDigest: options.fileDigest,
        collections: { [collection.kind]: { count: records.length, records: records.slice(offset, offset + limit),
          nextOffset: offset + limit < records.length ? offset + limit : null } },
      }));
    } catch (error) {
      return configErrorResponse(c, error);
    }
  });

  // ------------------------------------------------------------- GET /fields
  // Flattened field-view entries scoped to a page's globals fields (?page=)
  // and/or a dotted prefix (?prefix=). Page scope mirrors the client's
  // lookupFieldEntry rule (exact path or descendant); database-priority
  // prefixes rooted on the page are included so reset controls keep working.
  app.get("/fields", async (c) => {
    try {
      const pageParam = c.req.query("page");
      const prefixParam = c.req.query("prefix");
      if (pageParam === undefined && prefixParam === undefined) {
        return c.json({ error: "invalid_request", message: "GET /fields requires a page or prefix query parameter." }, 400);
      }
      const keys: (readonly string[])[] = [];
      if (pageParam !== undefined) {
        const page = configUiSpec(options.requireV2).pages.find((candidate) => candidate.id === pageParam);
        if (page === undefined) {
          return c.json({ error: "invalid_request", message: `Unknown page "${pageParam}".` }, 400);
        }
        keys.push(...pageGlobalsFieldPaths(page));
        const roots = new Set(keys.map((key) => key[0]!));
        for (const prefix of DATABASE_PRIORITY_PREFIXES) {
          if (roots.has(prefix[0]!)) keys.push(prefix);
        }
      }
      if (prefixParam !== undefined) {
        const tokens = parsePrefixQuery(prefixParam);
        if (tokens === null) {
          return c.json({ error: "invalid_request", message: "Query 'prefix' must be a non-empty dotted config path." }, 400);
        }
        keys.push(tokens);
      }
      const view = await loadView();
      view.fields ??= buildEffectiveConfigView(view.merged, view.effective);
      const fields = keys.length === 0 ? [] : view.fields.filter((field) => fieldViewEntryInScope(field.path, keys));
      return c.json({ namespace: options.namespace, head: view.head, fileDigest: options.fileDigest,
        fields: redactFieldsView(fields) });
    } catch (error) {
      return configErrorResponse(c, error);
    }
  });

  // ------------------------------------------------------------ GET /globals
  // Effective-globals subtree at a dotted prefix (entity collections are
  // stripped; they serve through /collections/:kind). Absent paths read null.
  app.get("/globals", async (c) => {
    try {
      const prefixParam = c.req.query("prefix");
      if (prefixParam === undefined) {
        return c.json({ error: "invalid_request", message: "GET /globals requires a prefix query parameter." }, 400);
      }
      const tokens = parsePrefixQuery(prefixParam);
      if (tokens === null) {
        return c.json({ error: "invalid_request", message: "Query 'prefix' must be a non-empty dotted config path." }, 400);
      }
      const view = await loadView();
      let current: unknown = globalsOf(view, options);
      for (const token of tokens) {
        current = current !== null && typeof current === "object" && !Array.isArray(current)
          ? (current as Record<string, unknown>)[token]
          : undefined;
      }
      return c.json({ namespace: options.namespace, head: view.head, fileDigest: options.fileDigest,
        prefix: tokens.join("."), value: current === undefined ? null : current });
    } catch (error) {
      return configErrorResponse(c, error);
    }
  });

  // ------------------------------------------------------ GET /builtin-assets
  // Read-only built-in template/prompt documents (never stored); the
  // dashboard offers them as copy sources on the Templates/Prompts pages.
  app.get("/builtin-assets", (c) => {
    const kind = c.req.query("kind");
    if (kind !== "templates" && kind !== "prompts") {
      return c.json({ error: "invalid_request", message: "Query 'kind' must be templates or prompts." }, 400);
    }
    if (kind === "prompts") return c.json({ prompts: options.builtinPrompts ?? [] });
    return c.json({
      templates: listBuiltinTemplates(options.builtinTemplatesBaseDir).map((asset) => ({
        id: `${asset.channelKind}/${asset.kind}`,
        channelKind: asset.channelKind,
        kind: asset.kind,
        document: asset.document,
      })),
    });
  });

  app.get("/provider-presets", (c) => c.json({ providerPresets: MODEL_PROVIDER_PRESETS }));

  app.get("/pi-package-policies", async (c) => {
    const workspaceId = c.req.query("workspace");
    const scope = c.req.query("scope") ?? "global";
    if (!(scope === "global" || scope === "defaults" || scope === "workspace") ||
      (scope === "workspace" ? !workspaceId : workspaceId !== undefined)) {
      return c.json({ error: "invalid_request", message: "Choose global, defaults, or a named workspace." }, 400);
    }
    try {
      const { effective, database, head } = await loadView();
      const workspace = workspaceId === undefined || !Object.hasOwn(effective.workspaces.instances, workspaceId)
        ? undefined : effective.workspaces.instances[workspaceId];
      if (scope === "workspace" && workspace === undefined) return c.json({ error: "not_found", message: "Workspace not found." }, 404);
      const layers = [{ owner: "global", policy: effective.agent }] as Parameters<typeof mergePiPackagePolicies>[0][number][];
      const databasePath = scope === "global" ? ["agent"] : ["workspaces", "defaults", "agent"];
      let local: unknown = getPathValue(database.globals, databasePath);
      if (scope !== "global") layers.push({ owner: "workspace-defaults", policy: effective.workspaces.defaults.agent });
      if (scope === "workspace") {
        layers.push({ owner: `workspace:${workspaceId}`, policy: workspace?.agent });
        local = database.workspaceOverrides?.[workspaceId!] ??
          getPathValue(Object.values(database.entities?.workspaces ?? {}).find(record => record.name === workspaceId && record.enabled)?.value, ["agent"]);
      }
      const policies = mergePiPackagePolicies(layers);
      return c.json({
        revision: head?.activeRevision ?? null, editable: (options.formatVersion ?? 2) >= CONFIG_BUILTIN_AGENT_FORMAT,
        workspaces: Object.keys(effective.workspaces.instances).sort(),
        policies: await Promise.all(policies.map(async entry => ({
          ...entry, preparation: options.piPackageStatus ? await options.piPackageStatus(entry) : undefined,
        }))),
        overrides: { packages: getPathValue(local, ["packages"]), plugins: getPathValue(local, ["plugins"]) },
        store: effective.agent.package_store ?? {},
        storeOverrides: getPathValue(database.globals, ["agent", "package_store"]) ?? {},
      });
    } catch (error) {
      return configErrorResponse(c, error);
    }
  });

  const piActionSchema = z.strictObject({
    owner: z.string().min(1).max(256), name: piPackageNameSchema, expectedVersion: z.number().int().safe().nonnegative(),
    operationId: operationIdSchema,
  });
  for (const action of ["retry", "rollback", "resume"] as const) {
    app.post(`/pi-package-${action}`, async (c) => {
      if (!options.controlPiPackage || (options.formatVersion ?? 2) < CONFIG_BUILTIN_AGENT_FORMAT) {
        return c.json({ error: "not_found", message: "This Pi package action is unavailable." }, 404);
      }
      const body = await readJsonBody(c, piActionSchema, Math.min(maxBodyBytes, 4096));
      if (!body.ok) return body.response;
      try {
        const result = await options.controlPiPackage(action, body.value);
        if (result === "accepted") return action === "rollback" ? c.json({ state: "pinned" }) : c.json({ state: "queued" }, 202);
        return result === "changed" ? c.json({ error: "conflict", message: "Refresh package status before repeating the action." }, 409)
          : c.json({ error: "not_found", message: "The package policy or verified artifact is unavailable." }, 404);
      } catch (error) {
        return configErrorResponse(c, error);
      }
    });
  }

  // ----------------------------------------------------------- GET /schema
  app.get("/schema", (c) => {
    return c.json({
      protocolVersion: 2,
      uiSpec: configUiSpec(options.requireV2),
      formatVersion: options.formatVersion ?? 2,
      // Global prefixes where the database wins over the file (§3.15
      // exception); the dashboard renders reset controls for these pages.
      databasePriorityPrefixes: DATABASE_PRIORITY_PREFIXES.map((prefix) => prefix.join(".")),
      entityCollections: Object.values(CONFIG_ENTITY_COLLECTIONS).map((collection) => ({ kind: collection.kind, path: collection.path, idField: collection.idField, since: collection.since })),
      channelKinds: CHANNEL_KINDS,
      inventory: CONFIG_FIELD_INVENTORY.map((spec) => ({
        path: spec.path,
        valueKind: spec.valueKind,
        ownership: spec.ownership,
        inheritance: spec.inheritance,
        schemaStatus: spec.schemaStatus,
        capability: spec.capability ?? null,
        wired: spec.wired,
        status: spec.status ?? null,
        uiControl: spec.uiControl,
        testId: spec.testId ?? null,
      })),
    });
  });

  // ------------------------------------------------------ GET /options/:source
  app.get("/options/:source", async (c) => {
    const source = c.req.param("source");
    const handler = Object.hasOwn(CONFIG_OPTIONS_SOURCES, source) ? CONFIG_OPTIONS_SOURCES[source] : undefined;
    if (handler === undefined) {
      return c.json({ error: "invalid_request", message: `Unknown options source "${source}".` }, 400);
    }
    try {
      const view = await loadView();
      return c.json(redactDeep({ source, head: view.head, fileDigest: options.fileDigest,
        options: await handler(options, async () => view) }));
    } catch (error) {
      return configErrorResponse(c, error);
    }
  });

  // --------------------------------------------------------- POST /validate
  app.post("/validate", async (c) => {
    const body = await readJsonBody(c, validateRequestSchema, maxBodyBytes);
    if (!body.ok) return body.response;
    try {
      assertNoInlineCredentials(body.value.operations);
      const preview = await previewConfigChangeset({
        store: options.store,
        namespace: options.namespace,
        file: options.fileConfig,
        fileDigest: options.fileDigest,
        operations: body.value.operations as readonly ConfigChangesetOperation[],
        formatVersion: options.formatVersion ?? 2,
        secretSealing: options.secretSealing,
        validateEffective,
      });
      // A09: preview is side-effect free by contract; the preview service
      // itself never writes. Report shape only — no env values exist here.
      return c.json(redactDeep(preview));
    } catch (error) {
      return configErrorResponse(c, error);
    }
  });

  // ---------------------------------------------------- POST /preview-route
  app.post("/preview-route", async (c) => {
    const body = await readJsonBody(c, previewRouteRequestSchema, maxBodyBytes);
    if (!body.ok) return body.response;
    try {
      const loaded = await loadView();
      let effective = loaded.effective;
      const draft = body.value.draft;
      if (draft !== undefined) {
        if (draft.baseRevision !== (loaded.head?.activeRevision ?? null)) {
          return c.json({ error: "revision_conflict", headRevision: loaded.head?.activeRevision ?? null, message: "The staged draft is based on an older revision." }, 409);
        }
        assertNoInlineCredentials(draft.operations);
        effective = prepareConfigPublication({
          baseRevision: draft.baseRevision, fileDigest: options.fileDigest,
          operations: draft.operations as readonly ConfigChangesetOperation[],
          namespace: options.namespace, file: options.fileConfig, current: loaded.database,
          formatVersion: options.formatVersion ?? 2, operationId: "route-preview", actor: "preview",
        }).effective;
      }
      const preview = previewConfigRoute(effective, body.value.event);
      if (preview.status === "matched") {
        // Computed, validated workspace paths include a SHA-256 instance ID.
        // Entropy heuristics mistake these public identities for credentials;
        // keep the layout usable without relaxing redaction of source data.
        return c.json({ ...redactDeep(preview) as Record<string, unknown>,
          layout: preview.layout, workspaceInstanceId: preview.workspaceInstanceId });
      }
      return c.json(redactDeep(preview));
    } catch (error) {
      return configErrorResponse(c, error);
    }
  });

  // ------------------------------------------------------ POST /changesets
  app.post("/changesets", async (c) => {
    const body = await readJsonBody(c, changesetRequestSchema, maxBodyBytes);
    if (!body.ok) return body.response;
    try {
      assertNoInlineCredentials(body.value.operations);
      const current = await currentDatabaseRevision(options, body.value.baseRevision);
      const writeFormat = options.formatVersion ?? 2;
      const operations = body.value.operations as readonly ConfigChangesetOperation[];
      const prepared = prepareConfigPublication({
        namespace: options.namespace,
        baseRevision: body.value.baseRevision,
        operationId: body.value.operationId,
        actor: "admin-api",
        file: options.fileConfig,
        fileDigest: options.fileDigest,
        current: current.document,
        operations,
        formatVersion: Math.min(writeFormat, Math.max(current.formatVersion, minimumDatabaseFormatForChangeset(operations))),
      });
      validateEffective(prepared.effective);
      const result = await publishConfig(options.store, prepared, {
        secretSealing: options.secretSealing,
        ...(options.manager
          ? {
              install: async (preparedPublication, revision) => {
                await options.manager!.install({
                  effective: preparedPublication.effective,
                  revision: revision.revision,
                  revisionContentHash: revision.contentHash,
                  fileDigest: revision.fileDigest,
                  formatVersion: preparedPublication.formatVersion,
                });
              },
            }
          : {}),
      });
      if (result.status === "conflict") {
        return c.json({ error: "revision_conflict", headRevision: result.headRevision, message: scrubMessage(result.message) }, 409);
      }
      if (result.status === "committed_activating") {
        // A12: durable but not locally active — never reported as success.
        return c.json({
          status: "committed_activating",
          stage: result.stage,
          message: scrubMessage(result.message),
          revision: revisionMetadata(result.revision),
        }, 202);
      }
      return c.json({ status: "committed", snapshotId: result.snapshotId, revision: revisionMetadata(result.revision) });
    } catch (error) {
      if (isConfigError(error) && error.code === "operation_conflict") {
        return c.json({ error: "operation_conflict", message: scrubMessage(error.message) }, 409);
      }
      return configErrorResponse(c, error);
    }
  });

  // -------------------------------------------------- GET /operations/:id
  app.get("/operations/:operationId", async (c) => {
    const operationId = c.req.param("operationId");
    try {
      const status = await getConfigOperation(options.store, options.namespace, operationId);
      if (status.status === "not_found") {
        return c.json({ error: "not_found", message: `No operation "${operationId}" in namespace "${options.namespace}".` }, 404);
      }
      if (options.manager) {
        try {
          await options.manager.admission();
        } catch (error) {
          return c.json({ status: "committed_activating", revision: revisionMetadata(status.revision),
            message: isConfigError(error) ? scrubMessage(error.message) : "Runtime activation is unavailable." }, 202);
        }
      }
      return c.json({ status: "committed", revision: revisionMetadata(status.revision),
        ...(options.manager ? { runtime: options.manager.status() } : {}) });
    } catch (error) {
      return configErrorResponse(c, error);
    }
  });

  // ------------------------------------------------------- GET /revisions
  app.get("/revisions", async (c) => {
    try {
      const beforeRaw = c.req.query("before");
      const before = beforeRaw !== undefined ? Number(beforeRaw) : undefined;
      if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) {
        return c.json({ error: "invalid_request", message: "Query 'before' must be a positive integer revision." }, 400);
      }
      const revisions = await options.store.listRevisions(options.namespace, {
        limit: limitOf(c),
        ...(before !== undefined ? { before } : {}),
      });
      return c.json({ revisions: revisions.map(revisionMetadata) });
    } catch (error) {
      return configErrorResponse(c, error);
    }
  });

  // ------------------------------------------------ GET /revisions/:revision
  app.get("/revisions/:revision", async (c) => {
    const revisionNumber = Number(c.req.param("revision"));
    if (!Number.isSafeInteger(revisionNumber) || revisionNumber < 1) {
      return c.json({ error: "invalid_request", message: "Revision must be a positive integer." }, 400);
    }
    try {
      const revision = await options.store.readRevision(options.namespace, revisionNumber);
      if (revision === null) {
        return c.json({ error: "not_found", message: `Revision ${revisionNumber} not found.` }, 404);
      }
      const audit = await options.store.readAudit(options.namespace, { operationId: revision.operationId, limit: 10 });
      return c.json(redactDeep({
        revision: revisionMetadata(revision),
        document: revision.document,
        audit: audit.map((entry) => ({
          id: entry.id,
          action: entry.action,
          entityRefs: entry.entityRefs,
          redactedDiff: entry.redactedDiff,
          actor: entry.actor,
          timestamp: new Date(entry.timestamp).toISOString(),
        })),
      }));
    } catch (error) {
      return configErrorResponse(c, error);
    }
  });

  // ------------------------------------- POST /revisions/:revision/restore
  app.post("/revisions/:revision/restore", async (c) => {
    const revisionNumber = Number(c.req.param("revision"));
    if (!Number.isSafeInteger(revisionNumber) || revisionNumber < 1) {
      return c.json({ error: "invalid_request", message: "Revision must be a positive integer." }, 400);
    }
    const body = await readJsonBody(c, restoreRequestSchema, maxBodyBytes);
    if (!body.ok) return body.response;
    try {
      const prepared = await prepareConfigRestore(options.store, {
        namespace: options.namespace,
        revision: revisionNumber,
        operationId: body.value.operationId,
        actor: "admin-api",
        file: options.fileConfig,
        fileDigest: options.fileDigest,
        baseRevision: body.value.baseRevision,
        ...((options.formatVersion ?? 2) >= CONFIG_WORKSPACE_OVERRIDE_FORMAT ? {} : { formatVersion: options.formatVersion ?? 2 }),
      });
      assertNoInlineCredentials(prepared.document);
      validateEffective(prepared.effective);
      const result = await publishConfig(options.store, prepared, {
        secretSealing: options.secretSealing,
        ...(options.manager
          ? {
              install: async (preparedPublication, revision) => {
                await options.manager!.install({
                  effective: preparedPublication.effective,
                  revision: revision.revision,
                  revisionContentHash: revision.contentHash,
                  fileDigest: revision.fileDigest,
                  formatVersion: preparedPublication.formatVersion,
                });
              },
            }
          : {}),
      });
      if (result.status === "conflict") {
        return c.json({ error: "revision_conflict", headRevision: result.headRevision, message: scrubMessage(result.message) }, 409);
      }
      if (result.status === "committed_activating") {
        return c.json({
          status: "committed_activating",
          stage: result.stage,
          message: scrubMessage(result.message),
          revision: revisionMetadata(result.revision),
        }, 202);
      }
      return c.json({ status: "committed", snapshotId: result.snapshotId, revision: revisionMetadata(result.revision), restoredFrom: revisionNumber });
    } catch (error) {
      if (isConfigError(error) && error.code === "operation_conflict") {
        return c.json({ error: "operation_conflict", message: scrubMessage(error.message) }, 409);
      }
      return configErrorResponse(c, error);
    }
  });

  // ----------------------------------------------------------- GET /status
  app.get("/status", async (c) => {
    try {
      const head = await options.store.readHead(options.namespace);
      try {
        const generation = await options.manager?.admission();
        await options.manager?.heartbeat();
        const instances = (await options.manager?.instanceStatuses() ?? []).map(record => ({
          instanceId: record.key.slice("instance/".length), updatedAt: record.updatedAt, snapshotId: record.snapshotId,
          ready: record.updatedAt > Date.now() - 300_000 && (record.value as { databaseRevision?: number }).databaseRevision === (head?.activeRevision ?? null),
          version: record.value,
        }));
        return c.json({ namespace: options.namespace, head, manager: options.manager?.status() ?? null,
          instances,
          admission: { available: true, snapshotId: generation?.snapshotId ?? null,
            databaseRevision: generation?.databaseRevision ?? head?.activeRevision ?? null } });
      } catch (error) {
        return c.json({ namespace: options.namespace, head, manager: options.manager?.status() ?? null,
          admission: { available: false, reason: isConfigError(error) ? error.code : "store_unavailable" } }, 503);
      }
    } catch (error) {
      return configErrorResponse(c, error);
    }
  });

  return app;
}

async function currentDatabaseRevision(options: ConfigApiOptions, baseRevision: number | null): Promise<{ document: DatabaseConfigDocument; formatVersion: number }> {
  if (baseRevision === null) return { document: {}, formatVersion: 1 };
  const revision = await options.store.readRevision(options.namespace, baseRevision);
  if (revision === null) {
    throw new ConfigError("entity_not_found", `Base revision ${baseRevision} not found in namespace "${options.namespace}".`);
  }
  return { document: validateDatabaseDocument(revision.document, revision.formatVersion), formatVersion: revision.formatVersion };
}

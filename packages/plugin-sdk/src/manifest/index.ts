import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { z } from "zod";

import { createSdkError, ErrorCode } from "../errors/index.js";
import { ALL_PORTS, HOOK_OPERATIONS, Port, type HookOperation, type PortName } from "../events/index.js";
import { validateContract } from "../schemas/index.js";

const pluginIdPattern = /^[a-z][a-z0-9]*(?:\.[a-z0-9][a-z0-9-]*)+$/u;
const semverPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;
const semverRangePattern = /^(?:\^|~|>=|<=|>|<|=)?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const relativeFilePattern = /^\.\/[^\0\\]+$/u;

export const portProvideSchema = z.object({
  port: z.enum(ALL_PORTS as [PortName, ...PortName[]]),
  id: z.string().min(1),
  version: z.number().int().positive(),
}).strict();

export type PortProvideDeclaration = z.infer<typeof portProvideSchema>;

export const portRequireSchema = z.object({
  port: z.enum(ALL_PORTS as [PortName, ...PortName[]]),
  version: z.number().int().positive(),
  optional: z.boolean().optional(),
}).strict();

export type PortRequireDeclaration = z.infer<typeof portRequireSchema>;

export const hookDeclarationSchema = z.object({
  operation: z.enum(HOOK_OPERATIONS as unknown as [HookOperation, ...HookOperation[]]),
  phase: z.enum(["before", "after"]),
  order: z.number().int().default(0),
  before: z.array(z.string().min(1)).optional(),
  after: z.array(z.string().min(1)).optional(),
  timeoutMs: z.number().int().positive().max(60_000).default(1000),
  required: z.boolean().default(false),
  permissions: z.array(z.string().min(1)).default([]),
  composable: z.boolean().optional(),
}).strict();

export type HookDeclaration = z.infer<typeof hookDeclarationSchema>;

export const pluginDataMigrationRouteSchema = z.object({
  from: z.number().int().positive(),
  to: z.number().int().positive(),
  id: z.string().min(1),
}).strict().refine((m) => m.to !== m.from, { message: "migration from and to must differ" });

export const pluginDataDeclarationSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/u),
  schemaVersion: z.number().int().positive(),
  kind: z.enum(["durable", "rebuildable"]),
  migrations: z.array(pluginDataMigrationRouteSchema).default([]),
  storage: z.string().min(1),
}).strict();

export type PluginDataDeclaration = z.infer<typeof pluginDataDeclarationSchema>;

const evaluationContributionSchema = z.strictObject({
  contribution: z.string().min(1).max(128),
  metricVersion: z.string().regex(semverPattern),
  points: z.array(z.strictObject({
    key: z.string().regex(/^[a-z][a-z0-9_.-]{0,159}$/u),
    version: z.string().regex(semverPattern),
    unit: z.enum(["ratio", "count", "ms", "usd_micros"]),
  })).min(1).max(32),
});

export const pluginManifestSchema = z.object({
  id: z.string().regex(pluginIdPattern, "plugin id must be dot-separated lowercase segments"),
  version: z.string().regex(semverPattern, "version must be valid semver"),
  sdk: z.string().regex(semverRangePattern, "sdk must be valid semver range"),
  wire: z.array(z.number().int().positive()).min(1),
  entry: z.string().regex(relativeFilePattern, "entry must be a package-relative path starting with ./"),
  provides: z.array(portProvideSchema).default([]),
  requires: z.array(portRequireSchema).default([]),
  permissions: z.array(z.string().min(1)).default([]),
  hooks: z.array(hookDeclarationSchema).default([]),
  configSchema: z.string().regex(relativeFilePattern).optional(),
  templates: z.array(z.string().regex(relativeFilePattern)).default([]),
  prompts: z.array(z.string().regex(relativeFilePattern)).default([]),
  locales: z.record(z.string().min(1), z.string().regex(relativeFilePattern)).default({}),
  data: z.array(pluginDataDeclarationSchema).default([]),
  evaluation: z.array(evaluationContributionSchema).max(8).optional(),
}).strict().superRefine((manifest, ctx) => {
  const providedKeys = new Set<string>();
  for (const [index, entry] of manifest.provides.entries()) {
    const key = `${entry.port}:${entry.id}`;
    if (providedKeys.has(key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["provides", index],
        message: `duplicate provided contribution ${key}`,
      });
    }
    providedKeys.add(key);
  }
  const datasetIds = new Set<string>();
  for (const [index, dataset] of manifest.data.entries()) {
    if (datasetIds.has(dataset.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["data", index, "id"],
        message: `duplicate dataset id ${dataset.id}`,
      });
    }
    datasetIds.add(dataset.id);
  }
  const scorerIds = new Set<string>();
  for (const [index, scorer] of (manifest.evaluation ?? []).entries()) {
    if (scorerIds.has(scorer.contribution) || !providedKeys.has(Port.Scorer + ":" + scorer.contribution)) {
      ctx.addIssue({ code: "custom", path: ["evaluation", index, "contribution"], message: "evaluation requires a unique scorer contribution" });
    }
    scorerIds.add(scorer.contribution);
    const metricIds = new Set<string>();
    for (const [pointIndex, point] of scorer.points.entries()) {
      if (!point.key.startsWith(manifest.id + ".") || metricIds.has(point.key)) {
        ctx.addIssue({ code: "custom", path: ["evaluation", index, "points", pointIndex, "key"], message: "metric key must be unique in the plugin namespace" });
      }
      metricIds.add(point.key);
    }
  }
});

export type PluginManifest = z.infer<typeof pluginManifestSchema>;

export const pluginTrustLevelSchema = z.enum(["in_process", "isolated", "remote"]);
export type PluginTrustLevel = z.infer<typeof pluginTrustLevelSchema>;

export const pluginLockEntrySchema = z.object({
  pluginId: z.string().regex(pluginIdPattern),
  version: z.string().regex(semverPattern),
  digest: z.string().regex(/^sha256:[0-9a-f]{64}$/u),
  trust: pluginTrustLevelSchema,
  allowedPermissions: z.array(z.string().min(1)).default([]),
  allowedWorkspaces: z.array(z.string().min(1)).default([]),
  allowedDestinations: z.array(z.string().min(1)).default([]),
}).strict();

export type PluginLockEntry = z.infer<typeof pluginLockEntrySchema>;

export const pluginLockfileSchema = z.object({
  lockVersion: z.literal(1),
  sdkVersion: z.string().regex(semverPattern),
  plugins: z.array(pluginLockEntrySchema),
}).strict();

export type PluginLockfile = z.infer<typeof pluginLockfileSchema>;

export function parseManifest(raw: unknown): PluginManifest {
  return validateContract(pluginManifestSchema, raw, "aicr.plugin.json");
}

export function parseLockfile(raw: unknown): PluginLockfile {
  return validateContract(pluginLockfileSchema, raw, "aicr.lock.json");
}

/**
 * Ensure a manifest-referenced relative path resolves strictly inside packageRoot
 * without parent traversal or escaping via symlinks.
 */
export function resolveContainedPackagePath(packageRoot: string, relativePath: string): string {
  if (!relativePath.startsWith("./") || relativePath.includes("..") || relativePath.includes("\\")) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.manifest_path_invalid", {
      args: { path: relativePath },
    });
  }
  const rootReal = realpathSync(resolve(packageRoot));
  const candidate = resolve(rootReal, relativePath);
  const rel = relative(rootReal, candidate);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw createSdkError(ErrorCode.Denied, "errors.manifest_path_escape", {
      args: { path: relativePath },
    });
  }
  const stat = lstatSync(candidate);
  const realCandidate = realpathSync(candidate);
  const realRel = relative(rootReal, realCandidate);
  if (realRel.startsWith("..") || isAbsolute(realRel) || (!stat.isFile() && !stat.isSymbolicLink())) {
    throw createSdkError(ErrorCode.Denied, "errors.manifest_symlink_escape", {
      args: { path: relativePath },
    });
  }
  return realCandidate;
}

export function validateManifestFiles(packageRoot: string, manifest: PluginManifest): {
  readonly entryPath: string;
  readonly configSchemaPath?: string;
  readonly templatePaths: readonly string[];
  readonly promptPaths: readonly string[];
  readonly localePaths: Readonly<Record<string, string>>;
} {
  const entryPath = resolveContainedPackagePath(packageRoot, manifest.entry);
  const configSchemaPath = manifest.configSchema
    ? resolveContainedPackagePath(packageRoot, manifest.configSchema)
    : undefined;
  const templatePaths = manifest.templates.map((p) => resolveContainedPackagePath(packageRoot, p));
  const promptPaths = manifest.prompts.map((p) => resolveContainedPackagePath(packageRoot, p));
  const localePaths: Record<string, string> = {};
  for (const [locale, path] of Object.entries(manifest.locales)) {
    localePaths[locale] = resolveContainedPackagePath(packageRoot, path);
  }
  return {
    entryPath,
    ...(configSchemaPath ? { configSchemaPath } : {}),
    templatePaths,
    promptPaths,
    localePaths,
  };
}

export function readAndValidateManifestFile(packageRoot: string): {
  readonly manifest: PluginManifest;
  readonly files: ReturnType<typeof validateManifestFiles>;
  readonly digest: string;
} {
  const manifestPath = resolveContainedPackagePath(packageRoot, "./aicr.plugin.json");
  const rawText = readFileSync(manifestPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.manifest_invalid_json", { cause: error });
  }
  const manifest = parseManifest(parsed);
  const files = validateManifestFiles(packageRoot, manifest);
  const hash = createHash("sha256");
  hash.update(rawText);
  hash.update(readFileSync(files.entryPath));
  if (files.configSchemaPath) hash.update(readFileSync(files.configSchemaPath));
  for (const p of [...files.templatePaths, ...files.promptPaths, ...Object.values(files.localePaths)].sort()) {
    hash.update(readFileSync(p));
  }
  return { manifest, files, digest: `sha256:${hash.digest("hex")}` };
}

export function isSdkVersionCompatible(sdkRange: string, currentSdkVersion: string): boolean {
  const parse = (v: string) => {
    const clean = v.replace(/^[~^>=<]+/u, "").split("-")[0]!;
    const [maj, min, pat] = clean.split(".").map((n) => Number.parseInt(n, 10));
    return { maj: maj ?? 0, min: min ?? 0, pat: pat ?? 0 };
  };
  const cur = parse(currentSdkVersion);
  const req = parse(sdkRange);
  if (sdkRange.startsWith("^")) {
    if (req.maj === 0) {
      return cur.maj === 0 && cur.min === req.min && cur.pat >= req.pat;
    }
    return cur.maj === req.maj && (cur.min > req.min || (cur.min === req.min && cur.pat >= req.pat));
  }
  if (sdkRange.startsWith("~")) {
    return cur.maj === req.maj && cur.min === req.min && cur.pat >= req.pat;
  }
  if (sdkRange.startsWith(">=")) {
    return (
      cur.maj > req.maj ||
      (cur.maj === req.maj && cur.min > req.min) ||
      (cur.maj === req.maj && cur.min === req.min && cur.pat >= req.pat)
    );
  }
  return cur.maj === req.maj && cur.min === req.min && cur.pat === req.pat;
}

/**
 * Build typed contribution constant map from a validated manifest so plugins
 * never hardcode duplicate strings or modify central SDK enums.
 */
export function buildContributionConstants(manifest: PluginManifest): Readonly<Record<string, Readonly<Record<string, string>>>> {
  const grouped: Record<string, Record<string, string>> = {};
  for (const entry of manifest.provides) {
    const bucket = grouped[entry.port] ?? (grouped[entry.port] = {});
    const pascalKey = entry.id
      .split(/[^A-Za-z0-9]+/u)
      .filter(Boolean)
      .map((part) => part[0]!.toUpperCase() + part.slice(1))
      .join("");
    bucket[pascalKey] = entry.id;
  }
  return grouped;
}

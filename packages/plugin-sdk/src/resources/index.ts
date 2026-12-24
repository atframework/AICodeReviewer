import { createHash } from "node:crypto";
import { z } from "zod";

import { createSdkError, ErrorCode } from "../errors/index.js";

export const resourceIdSchema = z.object({
  owner: z.string().min(1),
  kind: z.enum(["prompt", "template", "locale", "schema", "skill"]),
  name: z.string().min(1),
  version: z.string().min(1),
  locale: z.string().min(1),
}).strict();

export type ResourceIdParts = z.infer<typeof resourceIdSchema>;

export function formatResourceId(parts: ResourceIdParts): string {
  return `${parts.owner}/${parts.kind}/${parts.name}@${parts.version}+${parts.locale}`;
}

export function parseResourceId(id: string): ResourceIdParts {
  const match = /^([^/]+)\/(prompt|template|locale|schema|skill)\/([^@]+)@([^+]+)\+(.+)$/u.exec(id);
  if (!match) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.invalid_resource_id", { args: { id } });
  }
  return {
    owner: match[1]!,
    kind: match[2] as ResourceIdParts["kind"],
    name: match[3]!,
    version: match[4]!,
    locale: match[5]!,
  };
}

export const localeBundleSchema = z.record(z.string().min(1), z.string());
export type LocaleBundle = z.infer<typeof localeBundleSchema>;

export function extractTemplatePlaceholders(text: string): readonly string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/gu)) {
    const key = match[1];
    if (key && !["if", "else", "each", "unless", "with"].includes(key)) {
      found.add(key);
    }
  }
  return [...found].sort();
}

export interface BilingualParityReport {
  readonly ok: boolean;
  readonly missingInEn: readonly string[];
  readonly missingInZhCn: readonly string[];
  readonly placeholderMismatches: readonly {
    readonly key: string;
    readonly zhCn: readonly string[];
    readonly en: readonly string[];
  }[];
}

export function validateBilingualParity(
  zhCn: LocaleBundle,
  en: LocaleBundle,
): BilingualParityReport {
  const zhKeys = new Set(Object.keys(zhCn));
  const enKeys = new Set(Object.keys(en));
  const missingInEn = [...zhKeys].filter((k) => !enKeys.has(k)).sort();
  const missingInZhCn = [...enKeys].filter((k) => !zhKeys.has(k)).sort();
  const placeholderMismatches: {
    readonly key: string;
    readonly zhCn: readonly string[];
    readonly en: readonly string[];
  }[] = [];

  for (const key of zhKeys) {
    if (!enKeys.has(key)) continue;
    const zhPh = extractTemplatePlaceholders(zhCn[key]!);
    const enPh = extractTemplatePlaceholders(en[key]!);
    if (zhPh.join(",") !== enPh.join(",")) {
      placeholderMismatches.push({ key, zhCn: zhPh, en: enPh });
    }
  }

  return {
    ok: missingInEn.length === 0 && missingInZhCn.length === 0 && placeholderMismatches.length === 0,
    missingInEn,
    missingInZhCn,
    placeholderMismatches,
  };
}

/**
 * Single-pass safe interpolation for untrusted data variables.
 * Never re-evaluates template expressions inside substituted values.
 */
export function renderSafeSinglePass(
  template: string,
  variables: Readonly<Record<string, string | number | boolean>>,
  options: { readonly allowedKeys?: ReadonlySet<string>; readonly maxBytes?: number } = {},
): { readonly rendered: string; readonly digest: string; readonly usedKeys: readonly string[] } {
  const used = new Set<string>();
  const rendered = template.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/gu, (_full, key: string) => {
    if (options.allowedKeys && !options.allowedKeys.has(key)) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.template_unknown_variable", { args: { key } });
    }
    const value = variables[key];
    if (value === undefined) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.template_missing_variable", { args: { key } });
    }
    used.add(key);
    return String(value);
  });
  if (options.maxBytes !== undefined && Buffer.byteLength(rendered, "utf8") > options.maxBytes) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.template_output_too_large", {
      args: { maxBytes: options.maxBytes },
    });
  }
  const digest = createHash("sha256").update(rendered, "utf8").digest("hex");
  return { rendered, digest, usedKeys: [...used].sort() };
}

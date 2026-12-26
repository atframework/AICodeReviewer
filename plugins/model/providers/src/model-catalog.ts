import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export type CatalogModelStatus =
  | "stable"
  | "preview"
  | "experimental"
  | "alpha"
  | "beta"
  | "deprecated"
  | "shutdown";

export interface BundledModelCatalogEntry {
  readonly catalogId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly displayName?: string;
  readonly family?: string;
  readonly contextWindow?: number;
  readonly maxInputTokens?: number;
  readonly maxOutputTokens?: number;
  readonly costInputPerMTok?: number;
  readonly costOutputPerMTok?: number;
  readonly costCacheReadPerMTok?: number;
  readonly costCacheWritePerMTok?: number;
  readonly supportsToolCall?: boolean;
  readonly supportsVision?: boolean;
  readonly supportsCachePrompt?: boolean;
  readonly supportsReasoning?: boolean;
  readonly supportedReasoningEfforts?: readonly string[];
  readonly supportsStructuredOutput?: boolean;
  readonly modelStatus?: CatalogModelStatus;
  readonly openWeights?: boolean;
  readonly providerDisplayName?: string;
  readonly endpoint?: string;
}

const MODEL_STATUS_VALUES = new Set<CatalogModelStatus>([
  "stable", "preview", "experimental", "alpha", "beta", "deprecated", "shutdown",
]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function asNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function asBoolean(v: unknown): boolean | undefined {
  return typeof v === "boolean" ? v : undefined;
}

function asStringArray(v: unknown): readonly string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v.filter((x): x is string => typeof x === "string" && x.length > 0);
  return out.length > 0 ? out : undefined;
}

export function parseModelsDevApiJson(json: unknown): ReadonlyMap<string, BundledModelCatalogEntry> {
  if (!isPlainObject(json)) {
    throw new TypeError("models.dev api.json root must be a JSON object keyed by provider id.");
  }
  const catalog = new Map<string, BundledModelCatalogEntry>();
  for (const [providerId, providerValue] of Object.entries(json)) {
    if (!isPlainObject(providerValue) || !isPlainObject(providerValue["models"])) continue;
    const providerDisplayName = asString(providerValue["name"]);
    for (const [modelId, raw] of Object.entries(providerValue["models"])) {
      if (!isPlainObject(raw)) continue;
      const limit = isPlainObject(raw["limit"]) ? raw["limit"] : {};
      const cost = isPlainObject(raw["cost"]) ? raw["cost"] : {};
      const modalities = isPlainObject(raw["modalities"]) ? raw["modalities"] : {};
      const inputModalities = asStringArray(modalities["input"]);
      const costCacheRead = asNumber(cost["cache_read"]);
      const costCacheWrite = asNumber(cost["cache_write"]);
      const statusStr = asString(raw["status"])?.toLowerCase();
      const modelStatus = statusStr && MODEL_STATUS_VALUES.has(statusStr as CatalogModelStatus)
        ? (statusStr as CatalogModelStatus)
        : asBoolean(raw["experimental"])
          ? "experimental"
          : undefined;
      const efforts: string[] = [];
      if (Array.isArray(raw["reasoning_options"])) {
        for (const opt of raw["reasoning_options"]) {
          if (isPlainObject(opt) && opt["type"] === "effort" && Array.isArray(opt["values"])) {
            for (const val of opt["values"]) {
              if (typeof val === "string" && val.length > 0 && !efforts.includes(val)) efforts.push(val);
            }
          }
        }
      }
      const entry: BundledModelCatalogEntry = {
        catalogId: `${providerId}/${modelId}`,
        providerId,
        modelId,
        ...(asString(providerValue["api"]) ? { endpoint: asString(providerValue["api"])! } : {}),
        ...(asString(raw["name"]) ? { displayName: asString(raw["name"])! } : {}),
        ...(asString(raw["family"]) ? { family: asString(raw["family"])! } : {}),
        ...(asNumber(limit["context"]) !== undefined ? { contextWindow: asNumber(limit["context"])! } : {}),
        ...(asNumber(limit["input"]) !== undefined ? { maxInputTokens: asNumber(limit["input"])! } : {}),
        ...(asNumber(limit["output"]) !== undefined ? { maxOutputTokens: asNumber(limit["output"])! } : {}),
        ...(asNumber(cost["input"]) !== undefined ? { costInputPerMTok: asNumber(cost["input"])! } : {}),
        ...(asNumber(cost["output"]) !== undefined ? { costOutputPerMTok: asNumber(cost["output"])! } : {}),
        ...(costCacheRead !== undefined ? { costCacheReadPerMTok: costCacheRead } : {}),
        ...(costCacheWrite !== undefined ? { costCacheWritePerMTok: costCacheWrite } : {}),
        ...(asBoolean(raw["tool_call"]) !== undefined ? { supportsToolCall: asBoolean(raw["tool_call"])! } : {}),
        supportsVision: asBoolean(raw["attachment"]) === true || (inputModalities?.includes("image") ?? false),
        ...(costCacheRead !== undefined || costCacheWrite !== undefined ? { supportsCachePrompt: true } : {}),
        ...(asBoolean(raw["reasoning"]) !== undefined ? { supportsReasoning: asBoolean(raw["reasoning"])! } : {}),
        ...(efforts.length > 0 ? { supportedReasoningEfforts: efforts } : {}),
        ...(asBoolean(raw["structured_output"]) !== undefined ? { supportsStructuredOutput: asBoolean(raw["structured_output"])! } : {}),
        ...(modelStatus ? { modelStatus } : {}),
        ...(asBoolean(raw["open_weights"]) !== undefined ? { openWeights: asBoolean(raw["open_weights"])! } : {}),
        ...(providerDisplayName ? { providerDisplayName } : {}),
      };
      catalog.set(entry.catalogId, entry);
    }
  }
  return catalog;
}

let cachedBundledCatalog: ReadonlyMap<string, BundledModelCatalogEntry> | undefined;

export function loadBundledModelCatalog(): ReadonlyMap<string, BundledModelCatalogEntry> {
  if (cachedBundledCatalog) return cachedBundledCatalog;
  const assetPath = fileURLToPath(new URL("../assets/models-dev.json", import.meta.url));
  const raw = JSON.parse(readFileSync(assetPath, "utf8")) as unknown;
  cachedBundledCatalog = parseModelsDevApiJson(raw);
  return cachedBundledCatalog;
}

export function resolveCatalogEntry(
  catalog: ReadonlyMap<string, BundledModelCatalogEntry>,
  providerId: string,
  modelId: string,
  hints?: { readonly overrideCatalogId?: string; readonly catalogProvider?: string },
): { readonly entry: BundledModelCatalogEntry; readonly matchedCatalogId: string; readonly matchStrategy: "explicit" | "catalog_provider" | "direct" | "fuzzy" } | undefined {
  if (hints?.overrideCatalogId) {
    const entry = catalog.get(hints.overrideCatalogId);
    if (entry) return { entry, matchedCatalogId: hints.overrideCatalogId, matchStrategy: "explicit" };
  }
  if (hints?.catalogProvider) {
    const key = `${hints.catalogProvider}/${modelId}`;
    const entry = catalog.get(key);
    if (entry) return { entry, matchedCatalogId: key, matchStrategy: "catalog_provider" };
  }
  const directKey = `${providerId}/${modelId}`;
  const direct = catalog.get(directKey);
  if (direct) return { entry: direct, matchedCatalogId: directKey, matchStrategy: "direct" };
  for (const entry of catalog.values()) {
    if (entry.modelId === modelId) {
      return { entry, matchedCatalogId: entry.catalogId, matchStrategy: "fuzzy" };
    }
  }
  return undefined;
}

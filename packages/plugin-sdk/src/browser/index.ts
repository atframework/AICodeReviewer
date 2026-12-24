/**
 * Browser-safe SDK surface (`@aicr/plugin-sdk/browser`).
 * Strictly ZERO Node.js built-in imports so dashboard bundles never pull server
 * drivers, filesystem helpers, or crypto modules.
 */

export type LocaleCode = "zh-CN" | "en";

export type AdminFieldKind =
  | "text"
  | "number"
  | "boolean"
  | "select"
  | "multiselect"
  | "binding_ref"
  | "secret_ref"
  | "template_ref"
  | "json";

export interface AdminFieldSpec {
  readonly key: string;
  readonly kind: AdminFieldKind;
  readonly labelKey: string;
  readonly helpKey?: string;
  readonly required?: boolean;
  readonly options?: readonly { readonly value: string; readonly labelKey: string }[];
  readonly bindingPort?: string;
  readonly min?: number;
  readonly max?: number;
}

export interface AdminCardSpec {
  readonly id: string;
  readonly titleKey: string;
  readonly section: "overview" | "live" | "plugins" | "templates" | "skills" | "knowledge" | "context" | "metrics";
  readonly metrics: readonly {
    readonly key: string;
    readonly labelKey: string;
    readonly unit?: "count" | "percent" | "ms" | "bytes" | "tokens" | "usd_micros";
  }[];
}

export interface AdminActionSpec {
  readonly id: string;
  readonly labelKey: string;
  readonly permission: string;
  readonly requiresPreview: boolean;
  readonly dangerous?: boolean;
}

export interface AdminContributionView {
  readonly pluginId: string;
  readonly version: string;
  readonly fields: readonly AdminFieldSpec[];
  readonly cards: readonly AdminCardSpec[];
  readonly actions: readonly AdminActionSpec[];
}

export type BrowserLocaleDictionary = Readonly<Record<string, string>>;

export function formatLocalizedMessage(
  dictionary: BrowserLocaleDictionary,
  fallbackDictionary: BrowserLocaleDictionary,
  key: string,
  args: Readonly<Record<string, string | number | boolean>> = {},
): string {
  const template = dictionary[key] ?? fallbackDictionary[key] ?? key;
  return template.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/gu, (_m, argKey: string) =>
    args[argKey] !== undefined ? String(args[argKey]) : `{{${argKey}}}`,
  );
}

export const BrowserStatusCode = {
  Ok: "ok",
  Denied: "denied",
  Conflict: "conflict",
  Expired: "expired",
  NotFound: "not_found",
  InvalidContract: "invalid_contract",
} as const;

export type BrowserStatusCode = (typeof BrowserStatusCode)[keyof typeof BrowserStatusCode];

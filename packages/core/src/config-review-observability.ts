import { z } from "zod";

const localHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
const protectedHeaders = new Set(["accept", "host", "content-type", "content-length", "content-encoding",
  "transfer-encoding", "connection", "proxy-authorization", "proxy-connection", "trailer", "upgrade", "expect"]);

export function normalizeMetricsEndpoint(value: string): string | undefined {
  try {
    const url = new URL(value);
    if ((url.protocol !== "https:" && !(url.protocol === "http:" && localHosts.has(url.hostname))) ||
        url.username || url.password || url.href.includes("?") || url.href.includes("#")) return undefined;
    return url.href;
  } catch { return undefined; }
}

export function isMetricsHeaderName(value: string): boolean {
  return /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/u.test(value) && !protectedHeaders.has(value.toLowerCase());
}

export function isMetricsHeadersPath(path: readonly string[]): boolean {
  return path.slice(-4).join(".") === "observability.review_metrics.otlp.headers";
}

const supportedEndpoint = z.string().max(2048).refine(value => normalizeMetricsEndpoint(value) !== undefined,
  "Use an HTTPS metrics endpoint or a loopback HTTP endpoint without credentials, query or fragment.");

const headerSchema = z.strictObject({
  env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u).optional(),
  value: z.string().min(1).max(16_384).regex(/^[\x20-\x7e]+$/u).optional(),
  bound_endpoint: supportedEndpoint.optional(),
});
const headers = z.record(z.string().refine(isMetricsHeaderName, "Invalid or protected HTTP header name."), headerSchema);
const families = z.array(z.enum(["tgrep", "routing"])).min(1).max(2)
  .refine(values => new Set(values).size === values.length, "Select each metric family at most once.");
const workspaces = z.array(z.string().min(1).max(160).refine(value =>
  Array.from(value).every(character => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127),
  "Workspace IDs must not contain control characters.")).max(16)
  .refine(values => new Set(values).size === values.length, "Workspace IDs must be unique.");

const otlp = z.strictObject({
  enabled: z.boolean().optional(),
  protocol: z.enum(["http/protobuf"]).optional(),
  endpoint: supportedEndpoint.optional(),
  headers: headers.optional(),
  families: families.optional(),
  interval_seconds: z.number().int().min(15).max(3600).optional(),
  timeout_seconds: z.number().int().min(1).max(30).optional(),
  workspace_allowlist: workspaces.optional(),
}).superRefine((config, context) => {
  if ((config.enabled || Object.keys(config.headers ?? {}).length) && !config.endpoint) {
    context.addIssue({ code: "custom", path: ["endpoint"], message: "Configure the metrics endpoint first." });
  }
  const endpoint = config.endpoint && normalizeMetricsEndpoint(config.endpoint);
  const names = new Set<string>();
  const entries = Object.entries(config.headers ?? {});
  if (entries.length > 16) context.addIssue({ code: "custom", path: ["headers"], message: "Configure at most 16 headers." });
  for (const [name, header] of entries) {
    const canonical = name.toLowerCase();
    if (names.has(canonical)) context.addIssue({ code: "custom", path: ["headers", name], message: "Duplicate HTTP header name." });
    names.add(canonical);
    const fromEnvironment = header.env !== undefined && header.value === undefined && header.bound_endpoint === undefined;
    const literal = header.value !== undefined && header.env === undefined && header.bound_endpoint !== undefined &&
      endpoint !== undefined && endpoint === normalizeMetricsEndpoint(header.bound_endpoint);
    if (!fromEnvironment && !literal) context.addIssue({ code: "custom", path: ["headers", name],
      message: "Use an authorized environment reference or bind the literal to the exact configured endpoint." });
  }
});

export const reviewMetricsConfigSchema = z.strictObject({
  query_plan_sample_rate: z.number().min(0).max(1).optional(),
  retention_days: z.number().int().min(1).max(365).optional(),
  cache_scan_interval_seconds: z.number().int().min(60).max(3600).optional(),
  routing_window_hours: z.number().int().min(1).max(168).optional(),
  prometheus: z.strictObject({
    enabled: z.boolean().optional(),
    families: families.optional(),
    workspace_labels: z.boolean().optional(),
    workspace_allowlist: workspaces.optional(),
  }).optional(),
  otlp: otlp.optional(),
});

export type ReviewMetricsConfig = z.infer<typeof reviewMetricsConfigSchema>;

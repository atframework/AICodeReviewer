import type { Context } from "hono";

export const OBSERVABILITY_DAY_MS = 86_400_000;

function parseUtc(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u.test(value)) return Number.NaN;
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 19) !== value.slice(0, 19)) return Number.NaN;
  return timestamp;
}

export function readObservabilityWindow(context: Context, now = Date.now()) {
  const to = parseUtc(context.req.query("to"), now);
  const from = parseUtc(context.req.query("from"), to - OBSERVABILITY_DAY_MS);
  const workspace = context.req.query("workspace");
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > 31 * OBSERVABILITY_DAY_MS ||
    (workspace !== undefined && (!workspace.length || Buffer.byteLength(workspace) > 512 || /\p{Cc}/u.test(workspace)))) return null;
  return { from, to, ...(workspace === undefined ? {} : { workspace }) };
}

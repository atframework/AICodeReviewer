import { REVIEW_METRIC_HOUR_MS as hour, REVIEW_METRIC_MINUTE_MS as minute } from "./review-metric-rollup-schema.js";

type Family = "search" | "routing" | "planning";
type Width = typeof hour | typeof minute;
type Query = <Row extends object>(sql: string, values: (string | number)[]) => Promise<Row[]>;
type Window = { from: number; to: number; workspace?: string };
type Row = { workspace_id: string; bucket_at?: string | number | null };
type Span = { from: number; to: number };
type CacheRow = { hour_at: string | number; revision: string; format: number; hourly: string | null; minutely: string | null; oversized: number };
type Rebuilt = { hour_at: number; revision: string | null; hourly?: string; minutely?: string };
const formats: Readonly<Record<Family, number>> = { search: 1, routing: 3, planning: 1 };
const hotAge = 48 * hour;
const maxPayloadBytes = 1024 * 1024;
const maxWindowChars = 2 * 1024 * 1024;
const batchSize = 32;
const floor = (value: number, width: Width) => Math.floor(value / width) * width;
const ceil = (value: number, width: Width) => Math.ceil(value / width) * width;

function planWindow(window: Window, now: number, retentionDays: number, resolution?: number) {
  const hours: number[] = [];
  const minutes: Span[] = [];
  const raw: Span[] = [];
  const pushRaw = (from: number, to: number) => { if (from < to) raw.push({ from, to }); };
  const oldest = ceil(now - retentionDays * 24 * hour, hour);
  const from = Math.max(window.from, oldest);
  const to = Math.min(window.to, floor(now, hour) + hour);
  pushRaw(window.from, Math.min(from, window.to));
  pushRaw(Math.max(to, from), window.to);
  for (let start = floor(from, hour); start < to; start += hour) {
    const lo = Math.max(start, from);
    const hi = Math.min(start + hour, to);
    if (hi <= lo) break;
    if (lo === start && hi === start + hour && (resolution === undefined || resolution >= hour)) {
      hours.push(start);
    } else if (lo < now - hotAge || ceil(lo, minute) >= floor(hi, minute)) {
      pushRaw(lo, hi);
    } else {
      minutes.push({ from: ceil(lo, minute), to: floor(hi, minute) });
      pushRaw(lo, ceil(lo, minute));
      pushRaw(floor(hi, minute), hi);
    }
  }
  return { hours, minutes, raw };
}

function deserialize<T extends Row>(value: string | null | undefined, start: number, width: Width): T[] | undefined {
  if (!value) return undefined;
  try {
    const rows: unknown = JSON.parse(value);
    return Array.isArray(rows) && rows.every(row => row && typeof row.workspace_id === "string" &&
      row.bucket_at != null && Number(row.bucket_at) >= start && Number(row.bucket_at) < start + hour &&
      floor(Number(row.bucket_at), width) === Number(row.bucket_at)) ? rows as T[] : undefined;
  } catch { return undefined; }
}

function bucketEntries<T extends Row>(rows: readonly T[], width: Width) {
  const groups = new Map<number, T[]>();
  for (const row of rows) {
    const stamp = Number(row.bucket_at);
    if (row.bucket_at === null || row.bucket_at === undefined || !Number.isSafeInteger(stamp) || floor(stamp, width) !== stamp) {
      throw new Error("Invalid review metric bucket.");
    }
    const group = groups.get(stamp);
    if (group) group.push(row);
    else groups.set(stamp, [row]);
  }
  return groups;
}

function contiguousHours(hours: readonly number[]): Span[] {
  const ranges: Span[] = [];
  for (const from of hours) {
    const previous = ranges.at(-1);
    if (previous?.to === from) previous.to += hour;
    else ranges.push({ from, to: from + hour });
  }
  return ranges;
}

async function saveBuckets(query: Query, kind: "sqlite" | "postgres", namespace: string, family: Family, updates: Rebuilt[]) {
  const format = formats[family];
  const source = kind === "postgres"
    ? "SELECT * FROM jsonb_to_recordset(CAST(? AS jsonb)) AS rows(hour_at BIGINT, revision TEXT, hourly TEXT, minutely TEXT)"
    : `SELECT json_extract(value, '$.hour_at') AS hour_at, json_extract(value, '$.revision') AS revision,
      json_extract(value, '$.hourly') AS hourly, json_extract(value, '$.minutely') AS minutely FROM json_each(?)`;
  for (let offset = 0; offset < updates.length; offset += batchSize) {
    const entries = updates.slice(offset, offset + batchSize);
    const newRows = entries.filter(row => row.revision === null);
    const existing = entries.filter(row => row.revision !== null);
    if (newRows.length) await query(`WITH incoming AS (${source})
      INSERT INTO review_metric_rollups(namespace, family, hour_at, revision, format, hourly, minutely)
      SELECT ?, ?, hour_at, '', ${format}, hourly, minutely FROM incoming WHERE true
      ON CONFLICT(namespace, family, hour_at) DO NOTHING RETURNING hour_at`, [JSON.stringify(newRows), namespace, family]);
    if (existing.length) await query(`WITH incoming AS (${source})
      UPDATE review_metric_rollups AS stored SET format = ${format},
        hourly = COALESCE(incoming.hourly, CASE WHEN stored.format = ${format} THEN stored.hourly END),
        minutely = COALESCE(incoming.minutely, CASE WHEN stored.format = ${format} THEN stored.minutely END)
      FROM incoming WHERE stored.namespace = ? AND stored.family = ? AND stored.hour_at = incoming.hour_at
        AND stored.revision = incoming.revision RETURNING 1`, [JSON.stringify(existing), namespace, family]);
  }
}

/**
 * Persist only additive rows for aligned UTC buckets. Source writes invalidate both resolutions in their own
 * transaction. Compare the captured revision before caching to keep concurrent rebuilds from hiding late data.
 */
export async function readMetricRollups<T extends Row>(options: {
  kind: "sqlite" | "postgres"; query: Query; namespace: string; family: Family; window: Window;
  readRaw: (window: Window, width?: number) => Promise<T[]>; retentionDays?: number; now?: number; resolution?: number;
}): Promise<T[]> {
  const { kind, query, namespace, family, window, readRaw, now = Date.now(), retentionDays = 30, resolution } = options;
  const fallback = () => readRaw(window, resolution);
  if (window.to <= window.from || window.to - window.from > 31 * 24 * hour) return fallback();
  const { hours, minutes, raw } = planWindow(window, now, retentionDays, resolution);
  const minuteHours = minutes.map(span => floor(span.from, hour));
  const keys = [...hours, ...minuteHours];
  if (!keys.length) return fallback();
  try {
    const states = await query<CacheRow>(`WITH requested AS (
      SELECT hour_at, revision, format, hourly, CASE WHEN ? = 1 OR hour_at IN (?, ?) THEN minutely END AS minutely
      FROM review_metric_rollups WHERE namespace = ? AND family = ? AND hour_at >= ? AND hour_at <= ?
    ), sized AS (
      SELECT *, SUM(COALESCE(length(hourly), 0) + COALESCE(length(minutely), 0)) OVER () AS chars FROM requested
    )
    SELECT hour_at, revision, format, CASE WHEN chars <= ${maxWindowChars} THEN hourly END AS hourly,
      CASE WHEN chars <= ${maxWindowChars} THEN minutely END AS minutely,
      CASE WHEN chars > ${maxWindowChars} THEN 1 ELSE 0 END AS oversized FROM sized`,
    [resolution !== undefined && resolution < hour ? 1 : 0, minuteHours[0] ?? -1, minuteHours[1] ?? -1,
      namespace, family, Math.min(...keys), Math.max(...keys)]);
    if (states[0]?.oversized) return fallback();
    const cached = new Map(states.map(state => [Number(state.hour_at), state]));
    const rebuilt: Rebuilt[] = [];
    const result: T[] = [];
    const collect = (rows: readonly T[]) => {
      for (const row of rows) if (window.workspace === undefined || row.workspace_id === window.workspace) result.push(row);
    };
    const missing: number[] = [];
    for (const start of hours) {
      const state = cached.get(start);
      const rows = deserialize<T>(state?.format === formats[family] ? state.hourly : null, start, hour);
      if (rows) collect(rows);
      else missing.push(start);
    }
    for (const span of contiguousHours(missing)) {
      const groups = bucketEntries(await readRaw(span, hour), hour);
      for (let start = span.from; start < span.to; start += hour) {
        const rows = groups.get(start) ?? [];
        collect(rows);
        const payload = JSON.stringify(rows);
        if (Buffer.byteLength(payload) <= maxPayloadBytes) {
          rebuilt.push({ hour_at: start, revision: cached.get(start)?.revision ?? null, hourly: payload });
        }
      }
    }
    const minuteRows = new Map<number, T[]>();
    const missingMinutes = minuteHours.filter(start => {
      const state = cached.get(start);
      const rows = deserialize<T>(state?.format === formats[family] ? state.minutely : null, start, minute);
      if (rows) minuteRows.set(start, rows);
      return !rows;
    });
    for (const span of contiguousHours(missingMinutes)) {
      const rows = await readRaw(span, minute);
      for (const row of rows) {
        const start = floor(Number(row.bucket_at), hour);
        const group = minuteRows.get(start);
        if (group) group.push(row);
        else minuteRows.set(start, [row]);
      }
    }
    const refillMinutes = new Set(missingMinutes);
    for (const span of minutes) {
      const start = floor(span.from, hour);
      const rows = minuteRows.get(start) ?? [];
      collect(rows.filter(row => Number(row.bucket_at) >= span.from && Number(row.bucket_at) < span.to));
      if (refillMinutes.has(start)) {
        const payload = JSON.stringify(rows);
        if (Buffer.byteLength(payload) <= maxPayloadBytes) {
          rebuilt.push({ hour_at: start, revision: cached.get(start)?.revision ?? null, minutely: payload });
        }
      }
    }
    for (const span of raw) collect(await readRaw({ ...window, ...span }, resolution));
    // Losing the cache write (lock, peer invalidation or shutdown) does not lose the raw result.
    await saveBuckets(query, kind, namespace, family, rebuilt).catch(() => {});
    return result;
  } catch {
    return fallback();
  }
}

export async function purgeMetricRollups(query: Query, namespace: string, cutoff: number, now = Date.now()) {
  await query("DELETE FROM review_metric_rollups WHERE namespace = ? AND hour_at < ? RETURNING hour_at", [namespace, floor(cutoff, hour)]);
  await query("UPDATE review_metric_rollups SET minutely = NULL WHERE namespace = ? AND hour_at < ? AND minutely IS NOT NULL RETURNING hour_at",
    [namespace, floor(now - hotAge, hour)]);
}

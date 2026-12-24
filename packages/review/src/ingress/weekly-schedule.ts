/**
 * Weekly execution-window calendar with IANA timezone support, DST gap/repeat
 * handling, and overnight window attribution.
 */

export const SCHEDULE_WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type ScheduleWeekday = (typeof SCHEDULE_WEEKDAYS)[number];

const WEEKDAY_TO_INDEX: Readonly<Record<ScheduleWeekday, number>> = {
  mon: 0, tue: 1, wed: 2, thu: 3, fri: 4, sat: 5, sun: 6,
};

export interface ScheduleWindowInput {
  readonly start: string;
  readonly end: string;
}

export interface ScheduleRuleGroupInput {
  readonly days: readonly ScheduleWeekday[];
  readonly windows: readonly ScheduleWindowInput[];
}

export interface WeeklyScheduleInput {
  readonly timezone: string;
  readonly rules: readonly ScheduleRuleGroupInput[];
}

interface MinuteInterval {
  readonly startMin: number;
  readonly endMin: number;
}

export interface CompiledWeeklySchedule {
  readonly timezone: string;
  readonly unrestricted: boolean;
  readonly intervalsByDay: readonly (readonly MinuteInterval[])[];
  readonly canonical: string;
}

const MINUTES_PER_DAY = 1440;
const OFFSET_BRACKET_MS = 26 * 3_600_000;
const OFFSET_PROBE_MS = 12 * 3_600_000;
const START_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/u;
const END_TIME_PATTERN = /^(([01]\d|2[0-3]):[0-5]\d|24:00)$/u;

function hhmmToMinutes(value: string): number {
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));
}

export function parseWindowMinutes(window: ScheduleWindowInput): MinuteInterval {
  if (!START_TIME_PATTERN.test(window.start)) {
    throw new RangeError(`Invalid schedule window start "${window.start}": expected HH:mm in 00:00–23:59`);
  }
  if (!END_TIME_PATTERN.test(window.end)) {
    throw new RangeError(`Invalid schedule window end "${window.end}": expected HH:mm in 00:00–23:59 or 24:00`);
  }
  if (window.start === window.end) {
    throw new RangeError(`Invalid schedule window ${window.start}–${window.end}: start must differ from end`);
  }
  const startMin = hhmmToMinutes(window.start);
  const endRaw = window.end === "24:00" ? MINUTES_PER_DAY : hhmmToMinutes(window.end);
  const endMin = endRaw <= startMin ? endRaw + MINUTES_PER_DAY : endRaw;
  return { startMin, endMin };
}

export function isValidTimeZone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

function mergeIntervals(intervals: readonly MinuteInterval[]): MinuteInterval[] {
  const sorted = [...intervals].sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin);
  const merged: MinuteInterval[] = [];
  for (const iv of sorted) {
    const last = merged[merged.length - 1];
    if (last && iv.startMin <= last.endMin) {
      if (iv.endMin > last.endMin) {
        merged[merged.length - 1] = { startMin: last.startMin, endMin: iv.endMin };
      }
    } else {
      merged.push({ startMin: iv.startMin, endMin: iv.endMin });
    }
  }
  return merged;
}

export function compileWeeklySchedule(input: WeeklyScheduleInput): CompiledWeeklySchedule {
  if (!isValidTimeZone(input.timezone)) {
    throw new RangeError(`Invalid IANA timezone "${input.timezone}"`);
  }
  const perDay: MinuteInterval[][] = [[], [], [], [], [], [], []];
  for (const group of input.rules) {
    if (group.days.length === 0) throw new RangeError("schedule rule group must declare non-empty days");
    if (group.windows.length === 0) throw new RangeError("schedule rule group must declare non-empty windows");
    const dayIndexes = new Set<number>();
    for (const day of group.days) {
      const index = WEEKDAY_TO_INDEX[day];
      if (index === undefined) throw new RangeError(`Unknown schedule weekday "${day}"`);
      dayIndexes.add(index);
    }
    const windows = group.windows.map(parseWindowMinutes);
    for (const dayIndex of dayIndexes) perDay[dayIndex]?.push(...windows);
  }
  const intervalsByDay = perDay.map((intervals) => mergeIntervals(intervals));
  return {
    timezone: input.timezone,
    unrestricted: input.rules.length === 0,
    intervalsByDay,
    canonical: JSON.stringify({
      timezone: input.timezone,
      days: intervalsByDay.map((intervals) => intervals.map((iv) => [iv.startMin, iv.endMin])),
    }),
  };
}

interface CivilDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

function daysFromCivil(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const mp = month > 2 ? month - 3 : month + 9;
  const doy = Math.floor((153 * mp + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

function civilFromDays(epochDays: number): CivilDate {
  const z = epochDays + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const year = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp + (mp < 10 ? 3 : -9);
  return { year: month <= 2 ? year + 1 : year, month, day };
}

function weekdayIndex(date: CivilDate): number {
  return (((daysFromCivil(date.year, date.month, date.day) + 3) % 7) + 7) % 7;
}

export interface LocalParts extends CivilDate {
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timezone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    formatterCache.set(timezone, formatter);
  }
  return formatter;
}

export function getLocalParts(timezone: string, utcMs: number): LocalParts {
  const parts = getFormatter(timezone).formatToParts(new Date(utcMs));
  const values: Partial<Record<string, number>> = {};
  for (const part of parts) {
    if (part.type !== "literal") values[part.type] = Number(part.value);
  }
  const hour = values.hour === 24 ? 0 : values.hour;
  return {
    year: values.year ?? 0,
    month: values.month ?? 0,
    day: values.day ?? 0,
    hour: hour ?? 0,
    minute: values.minute ?? 0,
    second: values.second ?? 0,
  };
}

function getOffsetMs(timezone: string, utcMs: number): number {
  const parts = getLocalParts(timezone, utcMs);
  const localAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return localAsUtc - Math.floor(utcMs / 1000) * 1000;
}

export function localMinuteToUtcCandidates(timezone: string, target: LocalParts): number[] {
  const localAsUtc = Date.UTC(target.year, target.month - 1, target.day, target.hour, target.minute);
  const offsets = new Set<number>([
    getOffsetMs(timezone, localAsUtc - OFFSET_BRACKET_MS),
    getOffsetMs(timezone, localAsUtc),
    getOffsetMs(timezone, localAsUtc + OFFSET_BRACKET_MS),
  ]);
  const candidates = new Set<number>();
  for (const offset of offsets) {
    const utc = localAsUtc - offset;
    const parts = getLocalParts(timezone, utc);
    if (
      parts.year === target.year &&
      parts.month === target.month &&
      parts.day === target.day &&
      parts.hour === target.hour &&
      parts.minute === target.minute
    ) {
      candidates.add(utc);
    }
  }
  return [...candidates].sort((a, b) => a - b);
}

interface LocalPosition {
  readonly date: CivilDate;
  readonly weekday: number;
  readonly minuteOfDay: number;
}

function localPosition(timezone: string, utcMs: number): LocalPosition {
  const parts = getLocalParts(timezone, utcMs);
  const date = { year: parts.year, month: parts.month, day: parts.day };
  return { date, weekday: weekdayIndex(date), minuteOfDay: parts.hour * 60 + parts.minute };
}

function intervalsCovering(intervals: readonly MinuteInterval[], minute: number): MinuteInterval | undefined {
  return intervals.find((iv) => iv.startMin <= minute && minute < iv.endMin);
}

export function isAllowedInstant(schedule: CompiledWeeklySchedule, utcMs: number): boolean {
  if (schedule.unrestricted) return true;
  const position = localPosition(schedule.timezone, utcMs);
  if (intervalsCovering(schedule.intervalsByDay[position.weekday] ?? [], position.minuteOfDay)) return true;
  const previous = schedule.intervalsByDay[(position.weekday + 6) % 7] ?? [];
  return intervalsCovering(previous, position.minuteOfDay + MINUTES_PER_DAY) !== undefined;
}

function resolveWindowStart(timezone: string, date: CivilDate, interval: MinuteInterval, notBefore: number): number[] {
  const midnight = daysFromCivil(date.year, date.month, date.day) * 86_400_000;
  const localStart = midnight + interval.startMin * 60_000;
  const localEnd = midnight + interval.endMin * 60_000;
  const searchEnd = localEnd + OFFSET_BRACKET_MS;
  let segmentStart = Math.max(localStart - OFFSET_BRACKET_MS, Math.floor(notBefore / 1000) * 1000);
  if (segmentStart >= searchEnd) return [];
  let offset = getOffsetMs(timezone, segmentStart);
  let probeStart = segmentStart;
  const candidates: number[] = [];
  const appendSegment = (end: number): void => {
    const candidate = Math.max(notBefore, segmentStart, localStart - offset);
    if (candidate < Math.min(end, localEnd - offset)) candidates.push(candidate);
  };
  while (probeStart < searchEnd) {
    const probeEnd = Math.min(probeStart + OFFSET_PROBE_MS, searchEnd);
    const nextOffset = getOffsetMs(timezone, probeEnd);
    if (nextOffset !== offset) {
      let low = probeStart / 1000;
      let high = probeEnd / 1000;
      while (high - low > 1) {
        const middle = Math.floor((low + high) / 2);
        if (getOffsetMs(timezone, middle * 1000) === offset) low = middle;
        else high = middle;
      }
      const transition = high * 1000;
      appendSegment(transition);
      segmentStart = transition;
      offset = getOffsetMs(timezone, transition);
      probeStart = transition;
    } else {
      probeStart = probeEnd;
    }
  }
  appendSegment(searchEnd);
  return candidates;
}

export function nextAllowedInstant(schedule: CompiledWeeklySchedule, utcMs: number): number {
  if (schedule.unrestricted || isAllowedInstant(schedule, utcMs)) return utcMs;
  const origin = localPosition(schedule.timezone, utcMs);
  const originEpochDay = daysFromCivil(origin.date.year, origin.date.month, origin.date.day);
  let earliest = Number.POSITIVE_INFINITY;
  for (let dayOffset = -1; dayOffset <= 14; dayOffset++) {
    if ((originEpochDay + dayOffset) * 86_400_000 - OFFSET_BRACKET_MS >= earliest) break;
    const date = civilFromDays(originEpochDay + dayOffset);
    const weekday = (origin.weekday + dayOffset + 7) % 7;
    for (const iv of schedule.intervalsByDay[weekday] ?? []) {
      for (const utc of resolveWindowStart(schedule.timezone, date, iv, utcMs)) {
        earliest = Math.min(earliest, utc);
      }
    }
  }
  if (Number.isFinite(earliest)) return earliest;
  throw new RangeError(`Weekly schedule in ${schedule.timezone} produced no executable instant within 14 days`);
}

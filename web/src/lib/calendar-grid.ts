/**
 * Lightweight, zero-dependency headless calendar grid & layout engine.
 *
 * Uses native `Date` + `Intl.DateTimeFormat` exclusively so main bundle stays tiny
 * and both `ext-tables` (`TablesCalendarView`) and `ext-calendar` can share the
 * exact same deterministic date-matrix, multi-day bar packing, and timed-event
 * sweep-line layout primitives.
 */

/** Civil local date string in `YYYY-MM-DD` format (no timezone offset). */
export type DateKey = string;

/** 0 = Sunday, 1 = Monday. */
export type WeekStartDay = 0 | 1;

export interface ParsedDateValue {
  dateKey: DateKey;
  hasTime: boolean;
  /** Minutes since local midnight `[0, 1439]` when `hasTime` is true. */
  startMinutes?: number;
  /** Original Date instance when parsed from an ISO/datetime timestamp. */
  date: Date;
}

export interface CalendarDayCell {
  dateKey: DateKey;
  year: number;
  /** 0-indexed month (`0` = January, `11` = December). */
  month: number;
  day: number;
  /** 0 = Sunday .. 6 = Saturday. */
  weekday: number;
  inCurrentMonth: boolean;
  isToday: boolean;
  isWeekend: boolean;
}

export interface CalendarWeekRow {
  weekIndex: number;
  days: CalendarDayCell[];
  startKey: DateKey;
  endKey: DateKey;
}

export interface TimeSlot {
  index: number;
  startMinutes: number;
  endMinutes: number;
  label: string;
}

export interface SpanningCalendarItem<T = unknown> {
  id: string;
  startKey: DateKey;
  /** Inclusive end date (`YYYY-MM-DD`). Normalized so `endKey >= startKey`. */
  endKey: DateKey;
  title?: string;
  data: T;
}

export interface WeekSpanSegment<T = unknown> {
  item: SpanningCalendarItem<T>;
  /** 0-indexed start column within the 7-day week (`0..6`). */
  startCol: number;
  /** Number of columns spanned within this week (`1..7`). */
  span: number;
  /** 0-indexed vertical lane assigned by greedy interval packing. */
  lane: number;
  continuesBefore: boolean;
  continuesAfter: boolean;
}

export interface WeekLaneLayout<T = unknown> {
  visibleSegments: WeekSpanSegment<T>[];
  /** Count of overflow (hidden) items per day column (`length === 7`). */
  overflowByDay: number[];
  /** Hidden items per day column (`length === 7`) for `+N more` popovers. */
  hiddenItemsByDay: SpanningCalendarItem<T>[][];
  /** All items overlapping each day column (`length === 7`), sorted in visual lane order. */
  allItemsByDay: SpanningCalendarItem<T>[][];
  totalLanes: number;
}

export interface TimedCalendarItem<T = unknown> {
  id: string;
  /** Minutes from midnight `[0, 1440]`. */
  startMinutes: number;
  /** Minutes from midnight `[0, 1440]`. */
  endMinutes: number;
  data: T;
}

export interface PositionedTimedEvent<T = unknown> {
  item: TimedCalendarItem<T>;
  startMinutes: number;
  endMinutes: number;
  /** 0-indexed column within the connected overlap cluster. */
  column: number;
  /** Total columns in the connected overlap cluster. */
  totalColumns: number;
  /** Number of contiguous columns this event expands into. */
  colSpan: number;
  topPct: number;
  heightPct: number;
  leftPct: number;
  widthPct: number;
}

const DATE_ONLY_RE = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/;
const LOCAL_DATETIME_RE =
  /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[T\s](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/;
const ISO_OFFSET_OR_Z_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i;

function pad2(n: number): string {
  return String(Math.trunc(n)).padStart(2, "0");
}

function pad4(n: number): string {
  return String(Math.trunc(n)).padStart(4, "0");
}

function isValidCivilDate(year: number, monthIndex: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(monthIndex) || !Number.isInteger(day)) {
    return false;
  }
  if (monthIndex < 0 || monthIndex > 11 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, monthIndex, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === monthIndex &&
    probe.getUTCDate() === day
  );
}

/** Formats a local `Date` into civil `YYYY-MM-DD`. */
export function toDateKey(date: Date): DateKey {
  return `${pad4(date.getFullYear())}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** Builds a `YYYY-MM-DD` key from numeric `(year, monthIndex 0..11, day 1..31)`. */
export function makeDateKey(year: number, monthIndex: number, day: number): DateKey {
  const normalized = new Date(Date.UTC(year, monthIndex, day));
  return `${pad4(normalized.getUTCFullYear())}-${pad2(normalized.getUTCMonth() + 1)}-${pad2(
    normalized.getUTCDate(),
  )}`;
}

/** Parses a `YYYY-MM-DD` string into `{ year, month (0..11), day }` or `null` if invalid. */
export function parseDateKey(key: string): { year: number; month: number; day: number } | null {
  const m = DATE_ONLY_RE.exec(key.trim());
  if (!m) return null;
  const year = Number.parseInt(m[1]!, 10);
  const month = Number.parseInt(m[2]!, 10) - 1;
  const day = Number.parseInt(m[3]!, 10);
  if (!isValidCivilDate(year, month, day)) return null;
  return { year, month, day };
}

/** Converts a civil `YYYY-MM-DD` key into a local `Date` at 00:00:00 (safe from UTC shift). */
export function fromDateKey(key: DateKey): Date {
  const parsed = parseDateKey(key);
  if (!parsed) return new Date(Number.NaN);
  return new Date(parsed.year, parsed.month, parsed.day, 0, 0, 0, 0);
}

/** Returns today's civil `YYYY-MM-DD` key in local time. */
export function getTodayDateKey(now: Date = new Date()): DateKey {
  return toDateKey(now);
}

/** Lexicographic comparison of two `YYYY-MM-DD` keys (`-1`, `0`, `1`). */
export function compareDateKeys(a: DateKey, b: DateKey): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** Adds signed calendar days to a `YYYY-MM-DD` key without DST off-by-one drift. */
export function addDays(dateKey: DateKey, days: number): DateKey {
  const parsed = parseDateKey(dateKey);
  if (!parsed) return dateKey;
  const utc = Date.UTC(parsed.year, parsed.month, parsed.day + Math.trunc(days));
  const d = new Date(utc);
  return `${pad4(d.getUTCFullYear())}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

/** Returns signed integer days `endKey - startKey` using UTC midnight to avoid DST skew. */
export function diffDays(startKey: DateKey, endKey: DateKey): number {
  const s = parseDateKey(startKey);
  const e = parseDateKey(endKey);
  if (!s || !e) return 0;
  const msPerDay = 86_400_000;
  return Math.round(
    (Date.UTC(e.year, e.month, e.day) - Date.UTC(s.year, s.month, s.day)) / msPerDay,
  );
}

/** Adds signed months to `(year, monthIndex 0..11)` and normalizes rollover. */
export function addMonths(
  year: number,
  monthIndex: number,
  delta: number,
): { year: number; month: number } {
  const total = year * 12 + monthIndex + Math.trunc(delta);
  const nextYear = Math.floor(total / 12);
  const nextMonth = ((total % 12) + 12) % 12;
  return { year: nextYear, month: nextMonth };
}

/**
 * Parses flexible date/datetime values stored in table cells or API responses:
 * - Date-only strings (`YYYY-MM-DD`, `YYYY/MM/DD`) are parsed as local civil dates
 *   (never shifted backward by UTC midnight parsing).
 * - Datetime strings without offset (`YYYY-MM-DD HH:mm` / `YYYY-MM-DDTHH:mm`) are parsed as local time.
 * - RFC 3339 / ISO 8601 strings with `Z` or `±HH:MM` are converted to local calendar date & minutes.
 */
export function parseFlexibleDateInput(raw: unknown): ParsedDateValue | null {
  if (raw === null || raw === undefined) return null;
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) return null;
    const minutes = raw.getHours() * 60 + raw.getMinutes();
    return {
      dateKey: toDateKey(raw),
      hasTime: true,
      startMinutes: minutes,
      date: raw,
    };
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // 1. Pure date YYYY-MM-DD or YYYY/MM/DD
  const dateOnly = DATE_ONLY_RE.exec(trimmed);
  if (dateOnly) {
    const year = Number.parseInt(dateOnly[1]!, 10);
    const month = Number.parseInt(dateOnly[2]!, 10) - 1;
    const day = Number.parseInt(dateOnly[3]!, 10);
    if (!isValidCivilDate(year, month, day)) return null;
    const d = new Date(year, month, day, 0, 0, 0, 0);
    return {
      dateKey: `${pad4(year)}-${pad2(month + 1)}-${pad2(day)}`,
      hasTime: false,
      date: d,
    };
  }

  // 2. Local datetime without timezone suffix
  if (!ISO_OFFSET_OR_Z_RE.test(trimmed)) {
    const localDt = LOCAL_DATETIME_RE.exec(trimmed);
    if (localDt) {
      const year = Number.parseInt(localDt[1]!, 10);
      const month = Number.parseInt(localDt[2]!, 10) - 1;
      const day = Number.parseInt(localDt[3]!, 10);
      const hour = Number.parseInt(localDt[4]!, 10);
      const minute = Number.parseInt(localDt[5]!, 10);
      const second = localDt[6] ? Number.parseInt(localDt[6], 10) : 0;
      if (
        !isValidCivilDate(year, month, day) ||
        hour < 0 ||
        hour > 23 ||
        minute < 0 ||
        minute > 59 ||
        second < 0 ||
        second > 59
      ) {
        return null;
      }
      const d = new Date(year, month, day, hour, minute, second, 0);
      return {
        dateKey: `${pad4(year)}-${pad2(month + 1)}-${pad2(day)}`,
        hasTime: true,
        startMinutes: hour * 60 + minute,
        date: d,
      };
    }
  }

  // 3. RFC 3339 / ISO 8601 timestamp with timezone offset or Z
  const isoDatePrefix = /^(\d{4})-(\d{2})-(\d{2})T/.exec(trimmed);
  if (isoDatePrefix) {
    const year = Number.parseInt(isoDatePrefix[1]!, 10);
    const month = Number.parseInt(isoDatePrefix[2]!, 10) - 1;
    const day = Number.parseInt(isoDatePrefix[3]!, 10);
    if (!isValidCivilDate(year, month, day)) return null;
    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) return null;
    return {
      dateKey: toDateKey(parsed),
      hasTime: true,
      startMinutes: parsed.getHours() * 60 + parsed.getMinutes(),
      date: parsed,
    };
  }

  return null;
}

/**
 * Formats a `YYYY-MM-DD` civil date into the stored cell format for a table date/datetime field.
 */
export function formatDateValueForField(
  dateKey: DateKey,
  includeTime: boolean,
  defaultHour = 9,
): string {
  if (!includeTime) return dateKey;
  return `${dateKey}T${pad2(defaultHour)}:00:00`;
}

/**
 * Builds a deterministic 6-week (42-day) month grid matrix for the given `(year, monthIndex 0..11)`.
 * Supports both Monday-first (`1`, ISO / zh-CN default) and Sunday-first (`0`, US default).
 */
export function buildMonthGrid(
  year: number,
  monthIndex: number,
  options: {
    weekStartsOn?: WeekStartDay;
    todayKey?: DateKey;
  } = {},
): CalendarWeekRow[] {
  const weekStartsOn: WeekStartDay = options.weekStartsOn ?? 1;
  const todayKey = options.todayKey ?? getTodayDateKey();

  const firstOfMonthUtc = new Date(Date.UTC(year, monthIndex, 1));
  const firstWeekday = firstOfMonthUtc.getUTCDay(); // 0=Sun..6=Sat
  const leadingDays = (firstWeekday - weekStartsOn + 7) % 7;

  const weeks: CalendarWeekRow[] = [];
  for (let weekIndex = 0; weekIndex < 6; weekIndex += 1) {
    const days: CalendarDayCell[] = [];
    for (let col = 0; col < 7; col += 1) {
      const offset = weekIndex * 7 + col - leadingDays;
      const cellUtc = new Date(Date.UTC(year, monthIndex, 1 + offset));
      const cy = cellUtc.getUTCFullYear();
      const cm = cellUtc.getUTCMonth();
      const cd = cellUtc.getUTCDate();
      const weekday = cellUtc.getUTCDay();
      const dateKey = `${pad4(cy)}-${pad2(cm + 1)}-${pad2(cd)}`;
      days.push({
        dateKey,
        year: cy,
        month: cm,
        day: cd,
        weekday,
        inCurrentMonth: cy === year && cm === monthIndex,
        isToday: dateKey === todayKey,
        isWeekend: weekday === 0 || weekday === 6,
      });
    }
    weeks.push({
      weekIndex,
      days,
      startKey: days[0]!.dateKey,
      endKey: days[6]!.dateKey,
    });
  }
  return weeks;
}

/**
 * Builds the 7 consecutive `CalendarDayCell`s for the week containing `anchorKey`.
 */
export function buildWeekDays(
  anchorKey: DateKey,
  options: {
    weekStartsOn?: WeekStartDay;
    todayKey?: DateKey;
  } = {},
): CalendarDayCell[] {
  const parsed = parseDateKey(anchorKey);
  if (!parsed) return [];
  const weekStartsOn: WeekStartDay = options.weekStartsOn ?? 1;
  const todayKey = options.todayKey ?? getTodayDateKey();
  const anchorUtc = new Date(Date.UTC(parsed.year, parsed.month, parsed.day));
  const anchorWeekday = anchorUtc.getUTCDay();
  const deltaToStart = (anchorWeekday - weekStartsOn + 7) % 7;

  const days: CalendarDayCell[] = [];
  for (let col = 0; col < 7; col += 1) {
    const cellUtc = new Date(Date.UTC(parsed.year, parsed.month, parsed.day - deltaToStart + col));
    const cy = cellUtc.getUTCFullYear();
    const cm = cellUtc.getUTCMonth();
    const cd = cellUtc.getUTCDate();
    const weekday = cellUtc.getUTCDay();
    const dateKey = `${pad4(cy)}-${pad2(cm + 1)}-${pad2(cd)}`;
    days.push({
      dateKey,
      year: cy,
      month: cm,
      day: cd,
      weekday,
      inCurrentMonth: cy === parsed.year && cm === parsed.month,
      isToday: dateKey === todayKey,
      isWeekend: weekday === 0 || weekday === 6,
    });
  }
  return days;
}

/**
 * Generates uniform time slots for Day/Week views (e.g. 00:00..24:00 in 60-minute increments).
 */
export function buildDayTimeSlots(
  options: {
    startHour?: number;
    endHour?: number;
    stepMinutes?: number;
    locale?: string;
  } = {},
): TimeSlot[] {
  const startHour = Math.max(0, Math.min(23, Math.trunc(options.startHour ?? 0)));
  const endHour = Math.max(startHour + 1, Math.min(24, Math.trunc(options.endHour ?? 24)));
  const stepMinutes = Math.max(15, Math.min(120, Math.trunc(options.stepMinutes ?? 60)));

  const startTotal = startHour * 60;
  const endTotal = endHour * 60;
  const slots: TimeSlot[] = [];
  let index = 0;
  for (let m = startTotal; m < endTotal; m += stepMinutes) {
    slots.push({
      index,
      startMinutes: m,
      endMinutes: Math.min(endTotal, m + stepMinutes),
      label: formatShortTime(m, options.locale),
    });
    index += 1;
  }
  return slots;
}

/**
 * Greedy interval-packing for all-day and multi-day spanning bars within a single 7-day week row.
 *
 * - Sorts intersecting items by earliest start column, then longest span (keeping multi-day bars
 *   visually contiguous in top lanes), then deterministic `id`.
 * - Assigns each bar to the lowest non-overlapping horizontal lane.
 * - Caps visible lanes at `maxVisibleLanes` (default `3`) and tallies `+N more` overflow per day.
 */
export function packWeekSpanningBars<T>(
  week: CalendarWeekRow,
  items: ReadonlyArray<SpanningCalendarItem<T>>,
  options: {
    maxVisibleLanes?: number;
  } = {},
): WeekLaneLayout<T> {
  const maxVisibleLanes = Math.max(1, Math.trunc(options.maxVisibleLanes ?? 3));

  interface RawSeg {
    item: SpanningCalendarItem<T>;
    startCol: number;
    endCol: number;
    span: number;
    continuesBefore: boolean;
    continuesAfter: boolean;
  }

  const intersecting: RawSeg[] = [];
  for (const item of items) {
    const normEnd = compareDateKeys(item.endKey, item.startKey) < 0 ? item.startKey : item.endKey;
    if (
      compareDateKeys(normEnd, week.startKey) < 0 ||
      compareDateKeys(item.startKey, week.endKey) > 0
    ) {
      continue;
    }
    const clampedStart =
      compareDateKeys(item.startKey, week.startKey) < 0 ? week.startKey : item.startKey;
    const clampedEnd = compareDateKeys(normEnd, week.endKey) > 0 ? week.endKey : normEnd;
    const startCol = Math.max(0, Math.min(6, diffDays(week.startKey, clampedStart)));
    const endCol = Math.max(startCol, Math.min(6, diffDays(week.startKey, clampedEnd)));
    intersecting.push({
      item: normEnd === item.endKey ? item : { ...item, endKey: normEnd },
      startCol,
      endCol,
      span: endCol - startCol + 1,
      continuesBefore: compareDateKeys(item.startKey, week.startKey) < 0,
      continuesAfter: compareDateKeys(normEnd, week.endKey) > 0,
    });
  }

  intersecting.sort((a, b) => {
    if (a.startCol !== b.startCol) return a.startCol - b.startCol;
    if (a.span !== b.span) return b.span - a.span;
    if (a.continuesBefore !== b.continuesBefore) return a.continuesBefore ? -1 : 1;
    return a.item.id.localeCompare(b.item.id);
  });

  // Track the rightmost occupied column in each lane.
  const laneEndCols: number[] = [];
  const placed: WeekSpanSegment<T>[] = [];

  for (const seg of intersecting) {
    let assignedLane = -1;
    for (let lane = 0; lane < laneEndCols.length; lane += 1) {
      if (laneEndCols[lane]! < seg.startCol) {
        assignedLane = lane;
        laneEndCols[lane] = seg.endCol;
        break;
      }
    }
    if (assignedLane === -1) {
      assignedLane = laneEndCols.length;
      laneEndCols.push(seg.endCol);
    }
    placed.push({
      item: seg.item,
      startCol: seg.startCol,
      span: seg.span,
      lane: assignedLane,
      continuesBefore: seg.continuesBefore,
      continuesAfter: seg.continuesAfter,
    });
  }

  const visibleSegments: WeekSpanSegment<T>[] = [];
  const overflowByDay = [0, 0, 0, 0, 0, 0, 0];
  const hiddenItemsByDay: SpanningCalendarItem<T>[][] = [[], [], [], [], [], [], []];
  const allItemsByDay: SpanningCalendarItem<T>[][] = [[], [], [], [], [], [], []];

  // Order placed segments by lane then startCol so day popovers list items in visual order.
  placed.sort((a, b) => {
    if (a.lane !== b.lane) return a.lane - b.lane;
    if (a.startCol !== b.startCol) return a.startCol - b.startCol;
    return a.item.id.localeCompare(b.item.id);
  });

  for (const seg of placed) {
    for (let col = seg.startCol; col < seg.startCol + seg.span; col += 1) {
      allItemsByDay[col]!.push(seg.item);
    }
    if (seg.lane < maxVisibleLanes) {
      visibleSegments.push(seg);
    } else {
      for (let col = seg.startCol; col < seg.startCol + seg.span; col += 1) {
        overflowByDay[col] = (overflowByDay[col] ?? 0) + 1;
        hiddenItemsByDay[col]!.push(seg.item);
      }
    }
  }

  return {
    visibleSegments,
    overflowByDay,
    hiddenItemsByDay,
    allItemsByDay,
    totalLanes: laneEndCols.length,
  };
}

/**
 * Sweep-line connected-component + greedy column assignment with compact rightward expansion
 * for overlapping timed events in Day/Week views (Google Calendar style).
 */
export function layoutOverlappingTimedEvents<T>(
  items: ReadonlyArray<TimedCalendarItem<T>>,
  options: {
    minDurationMinutes?: number;
    dayStartMinutes?: number;
    dayEndMinutes?: number;
  } = {},
): PositionedTimedEvent<T>[] {
  if (items.length === 0) return [];
  const minDuration = Math.max(5, options.minDurationMinutes ?? 15);
  const dayStart = Math.max(0, options.dayStartMinutes ?? 0);
  const dayEnd = Math.max(dayStart + 60, options.dayEndMinutes ?? 1440);
  const totalDaySpan = dayEnd - dayStart;

  interface NormalizedTimed {
    item: TimedCalendarItem<T>;
    start: number;
    end: number;
  }

  const normalized: NormalizedTimed[] = items
    .map((item) => {
      const clampedStart = Math.max(dayStart, Math.min(dayEnd - minDuration, item.startMinutes));
      const rawEnd = Math.max(item.endMinutes, clampedStart + minDuration);
      const clampedEnd = Math.max(clampedStart + minDuration, Math.min(dayEnd, rawEnd));
      return { item, start: clampedStart, end: clampedEnd };
    })
    .sort((a, b) => {
      if (a.start !== b.start) return a.start - b.start;
      const durDiff = b.end - b.start - (a.end - a.start);
      if (durDiff !== 0) return durDiff;
      return a.item.id.localeCompare(b.item.id);
    });

  // 1. Partition into connected overlap clusters via sweep-line.
  const clusters: NormalizedTimed[][] = [];
  let currentCluster: NormalizedTimed[] = [];
  let clusterMaxEnd = -1;

  for (const ev of normalized) {
    if (currentCluster.length === 0) {
      currentCluster.push(ev);
      clusterMaxEnd = ev.end;
    } else if (ev.start < clusterMaxEnd) {
      currentCluster.push(ev);
      if (ev.end > clusterMaxEnd) clusterMaxEnd = ev.end;
    } else {
      clusters.push(currentCluster);
      currentCluster = [ev];
      clusterMaxEnd = ev.end;
    }
  }
  if (currentCluster.length > 0) clusters.push(currentCluster);

  const results: PositionedTimedEvent<T>[] = [];

  // 2. Within each cluster, greedily assign columns and expand rightward into free space.
  for (const cluster of clusters) {
    const columns: NormalizedTimed[][] = [];
    const colOf = new Map<NormalizedTimed, number>();

    for (const ev of cluster) {
      let placedCol = -1;
      for (let c = 0; c < columns.length; c += 1) {
        const colEvents = columns[c]!;
        const last = colEvents[colEvents.length - 1]!;
        if (last.end <= ev.start) {
          placedCol = c;
          colEvents.push(ev);
          break;
        }
      }
      if (placedCol === -1) {
        placedCol = columns.length;
        columns.push([ev]);
      }
      colOf.set(ev, placedCol);
    }

    const totalColumns = Math.max(1, columns.length);
    for (const ev of cluster) {
      const col = colOf.get(ev) ?? 0;
      let colSpan = 1;
      for (let nextCol = col + 1; nextCol < totalColumns; nextCol += 1) {
        const overlapsNext = columns[nextCol]!.some(
          (other) => other.start < ev.end && ev.start < other.end,
        );
        if (overlapsNext) break;
        colSpan += 1;
      }

      const topPct = Number((((ev.start - dayStart) / totalDaySpan) * 100).toFixed(4));
      const heightPct = Number((((ev.end - ev.start) / totalDaySpan) * 100).toFixed(4));
      const leftPct = Number(((col / totalColumns) * 100).toFixed(4));
      const widthPct = Number(((colSpan / totalColumns) * 100).toFixed(4));

      results.push({
        item: ev.item,
        startMinutes: ev.start,
        endMinutes: ev.end,
        column: col,
        totalColumns,
        colSpan,
        topPct,
        heightPct,
        leftPct,
        widthPct,
      });
    }
  }

  return results;
}

/** Returns the active runtime IANA timezone identifier, falling back safely to `"UTC"`. */
export function getLocalTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return tz && tz.trim().length > 0 ? tz : "UTC";
  } catch {
    return "UTC";
  }
}

/**
 * Formats an IANA timezone badge with short GMT offset (e.g. `"Asia/Shanghai (GMT+8)"`).
 */
export function formatTimeZoneBadge(
  timeZone: string = getLocalTimeZone(),
  date: Date = new Date(),
  locale = "en",
): string {
  const tz = timeZone.trim() || "UTC";
  try {
    const parts = new Intl.DateTimeFormat(locale, {
      timeZone: tz,
      timeZoneName: "shortOffset",
    }).formatToParts(date);
    const offset = parts.find((p) => p.type === "timeZoneName")?.value;
    if (offset && offset !== tz) {
      return `${tz} (${offset})`;
    }
    return tz;
  } catch {
    return tz;
  }
}

/** Formats a localized month/year heading (e.g. `"2026年4月"` or `"April 2026"`). */
export function formatMonthHeading(year: number, monthIndex: number, locale = "en"): string {
  const probe = new Date(Date.UTC(year, monthIndex, 15, 12, 0, 0));
  try {
    return new Intl.DateTimeFormat(locale, {
      year: "numeric",
      month: "long",
      timeZone: "UTC",
    }).format(probe);
  } catch {
    return `${year}-${pad2(monthIndex + 1)}`;
  }
}

/** Formats the 7 weekday column headers starting from `weekStartsOn`. */
export function formatWeekdayHeaders(
  weekStartsOn: WeekStartDay = 1,
  locale = "en",
  style: "short" | "narrow" | "long" = "short",
): string[] {
  // 2026-01-04 is a known Sunday in UTC.
  const baseSundayUtcDay = 4;
  const headers: string[] = [];
  const fmt = new Intl.DateTimeFormat(locale, { weekday: style, timeZone: "UTC" });
  for (let i = 0; i < 7; i += 1) {
    const weekday = (weekStartsOn + i) % 7;
    const probe = new Date(Date.UTC(2026, 0, baseSundayUtcDay + weekday, 12, 0, 0));
    headers.push(fmt.format(probe));
  }
  return headers;
}

/** Formats a civil `YYYY-MM-DD` key into a human agenda day header with weekday. */
export function formatDayAgendaHeading(dateKey: DateKey, locale = "en"): string {
  const parsed = parseDateKey(dateKey);
  if (!parsed) return dateKey;
  const probe = new Date(Date.UTC(parsed.year, parsed.month, parsed.day, 12, 0, 0));
  try {
    return new Intl.DateTimeFormat(locale, {
      weekday: "short",
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    }).format(probe);
  } catch {
    return dateKey;
  }
}

/** Formats minutes from midnight (`0..1439`) as localized short time (24h `HH:mm` in zh-CN). */
export function formatShortTime(minutes: number, locale = "en"): string {
  const clamped = Math.max(0, Math.min(24 * 60, Math.trunc(minutes)));
  const h = Math.floor(clamped / 60) % 24;
  const m = clamped % 60;
  if (locale.startsWith("zh")) {
    return `${pad2(h)}:${pad2(m)}`;
  }
  const probe = new Date(Date.UTC(2026, 0, 1, h, m, 0));
  try {
    return new Intl.DateTimeFormat(locale, {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      timeZone: "UTC",
    }).format(probe);
  } catch {
    return `${pad2(h)}:${pad2(m)}`;
  }
}

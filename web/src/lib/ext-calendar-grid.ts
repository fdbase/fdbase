import type {
  CalendarRecurrenceScope,
  CalendarViewMode,
  EventOccurrence,
} from "../types/calendar.ts";

/**
 * Lightweight headless calendar grid & timezone engine.
 * Zero external date dependencies — pure TypeScript + native `Intl.DateTimeFormat`.
 */

export interface DateParts {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
}

export interface MonthGridCell {
  dateKey: string; // YYYY-MM-DD
  dayOfMonth: number;
  inCurrentMonth: boolean;
  isToday: boolean;
  weekday: number; // 0=Sun..6=Sat
}

export interface PackedBarSegment {
  occurrence: EventOccurrence;
  startCol: number; // 0..6 (or 0 for day view)
  span: number; // 1..7
  lane: number; // 0-based vertical track
  continuesBefore: boolean;
  continuesAfter: boolean;
}

export interface PackedAllDayResult {
  visibleBars: PackedBarSegment[];
  allBars: PackedBarSegment[];
  overflowByCol: number[];
  barsByCol: EventOccurrence[][];
  laneCount: number;
}

export interface PositionedTimedEvent {
  occurrence: EventOccurrence;
  startMin: number; // 0..1440
  endMin: number; // 0..1440
  topPct: number; // 0..100
  heightPct: number; // 0..100
  colIndex: number;
  colCount: number;
  colSpan: number;
  leftPct: number;
  widthPct: number;
}

export interface AgendaDateGroup {
  dateKey: string;
  occurrences: EventOccurrence[];
}

export const COMMON_IANA_TIMEZONES: ReadonlyArray<string> = Object.freeze([
  "Asia/Shanghai",
  "Asia/Tokyo",
  "Asia/Singapore",
  "Asia/Hong_Kong",
  "UTC",
  "Europe/London",
  "Europe/Berlin",
  "Europe/Paris",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "Australia/Sydney",
]);

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

export function getBrowserTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && tz.trim().length > 0) return tz;
  } catch {
    // Fallback below
  }
  return "UTC";
}

export function isValidTimeZone(tz: string): boolean {
  if (!tz || !tz.trim()) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function normalizeTimeZone(tz?: string): string {
  if (tz && isValidTimeZone(tz)) return tz;
  return getBrowserTimeZone();
}

export function buildDateKey(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${pad2(month)}-${pad2(day)}`;
}

export function parseDateKey(dateKey: string): DateParts {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateKey.trim());
  if (!m) {
    const now = new Date();
    return { year: now.getUTCFullYear(), month: now.getUTCMonth() + 1, day: now.getUTCDate() };
  }
  return {
    year: Number.parseInt(m[1], 10),
    month: Number.parseInt(m[2], 10),
    day: Number.parseInt(m[3], 10),
  };
}

export function dateKeyToUtcDate(dateKey: string): Date {
  const { year, month, day } = parseDateKey(dateKey);
  return new Date(Date.UTC(year, month - 1, day, 12, 0, 0, 0));
}

export function addDaysToDateKey(dateKey: string, deltaDays: number): string {
  const { year, month, day } = parseDateKey(dateKey);
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays, 12, 0, 0, 0));
  return buildDateKey(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

export function addMonthsToDateKey(dateKey: string, deltaMonths: number): string {
  const { year, month, day } = parseDateKey(dateKey);
  const targetFirst = new Date(Date.UTC(year, month - 1 + deltaMonths, 1, 12, 0, 0, 0));
  const targetYear = targetFirst.getUTCFullYear();
  const targetMonth = targetFirst.getUTCMonth() + 1;
  const maxDay = new Date(Date.UTC(targetYear, targetMonth, 0, 12, 0, 0, 0)).getUTCDate();
  return buildDateKey(targetYear, targetMonth, Math.min(day, maxDay));
}

export function compareDateKeys(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

export function diffDateKeys(startKey: string, endKey: string): number {
  const a = dateKeyToUtcDate(startKey).getTime();
  const b = dateKeyToUtcDate(endKey).getTime();
  return Math.round((b - a) / 86_400_000);
}

export function getWeekdayOfDateKey(dateKey: string): number {
  return dateKeyToUtcDate(dateKey).getUTCDay(); // 0=Sun..6=Sat
}

export function formatDateKeyInTz(date: Date, timeZone: string): string {
  const tz = normalizeTimeZone(timeZone);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  let y = "1970";
  let m = "01";
  let d = "01";
  for (const p of parts) {
    if (p.type === "year") y = p.value;
    else if (p.type === "month") m = p.value;
    else if (p.type === "day") d = p.value;
  }
  return `${y}-${m}-${d}`;
}

export function getTimeMinutesInTz(date: Date, timeZone: string): number {
  const tz = normalizeTimeZone(timeZone);
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  let hour = 0;
  let minute = 0;
  for (const p of parts) {
    if (p.type === "hour") hour = Number.parseInt(p.value, 10) % 24;
    else if (p.type === "minute") minute = Number.parseInt(p.value, 10);
  }
  return hour * 60 + minute;
}

export function formatTimeInTz(iso: string, timeZone: string, locale = "en-US"): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat(locale, {
    timeZone: normalizeTimeZone(timeZone),
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(d);
}

export function formatDateTimeInTz(iso: string, timeZone: string, locale = "en-US"): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat(locale, {
    timeZone: normalizeTimeZone(timeZone),
    year: "numeric",
    month: "short",
    day: "numeric",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(d);
}

export function formatDateLabel(dateKey: string, locale = "en-US"): string {
  const d = dateKeyToUtcDate(dateKey);
  return new Intl.DateTimeFormat(locale, {
    timeZone: "UTC",
    year: "numeric",
    month: "short",
    day: "numeric",
    weekday: "short",
  }).format(d);
}

export function formatWeekdayShort(dateKey: string, locale = "en-US"): string {
  const d = dateKeyToUtcDate(dateKey);
  return new Intl.DateTimeFormat(locale, {
    timeZone: "UTC",
    weekday: "short",
  }).format(d);
}

export function formatTimeZoneOffsetLabel(timeZone: string, refDate = new Date()): string {
  const tz = normalizeTimeZone(timeZone);
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      timeZoneName: "shortOffset",
    }).formatToParts(refDate);
    const offset = parts.find((p) => p.type === "timeZoneName")?.value;
    if (offset) return `${tz} (${offset})`;
  } catch {
    // Fallback to bare IANA name
  }
  return tz;
}

export function formatViewHeading(
  view: CalendarViewMode,
  anchorDateKey: string,
  locale = "en-US",
  weekStartsOn: 0 | 1 = 1,
): string {
  if (view === "month" || view === "agenda") {
    const d = dateKeyToUtcDate(anchorDateKey);
    return new Intl.DateTimeFormat(locale, {
      timeZone: "UTC",
      year: "numeric",
      month: "long",
    }).format(d);
  }
  if (view === "day") {
    return formatDateLabel(anchorDateKey, locale);
  }
  const week = buildWeekDates(anchorDateKey, weekStartsOn);
  const first = dateKeyToUtcDate(week[0]);
  const last = dateKeyToUtcDate(week[6]);
  const sameMonth = first.getUTCMonth() === last.getUTCMonth();
  const sameYear = first.getUTCFullYear() === last.getUTCFullYear();
  const fmtStart = new Intl.DateTimeFormat(locale, {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  }).format(first);
  const fmtEnd = new Intl.DateTimeFormat(locale, {
    timeZone: "UTC",
    ...(sameMonth ? {} : { month: "short" }),
    day: "numeric",
    year: "numeric",
  }).format(last);
  return `${fmtStart} – ${fmtEnd}`;
}

/**
 * Returns the 7 YYYY-MM-DD keys of the week containing `anchorDateKey`.
 * `weekStartsOn`: 1 = Monday (ISO default), 0 = Sunday.
 */
export function buildWeekDates(anchorDateKey: string, weekStartsOn: 0 | 1 = 1): string[] {
  const wd = getWeekdayOfDateKey(anchorDateKey);
  const offset = (wd - weekStartsOn + 7) % 7;
  const start = addDaysToDateKey(anchorDateKey, -offset);
  const days: string[] = [];
  for (let i = 0; i < 7; i += 1) {
    days.push(addDaysToDateKey(start, i));
  }
  return days;
}

/**
 * Builds a fixed 6-week × 7-day (42 cell) Month matrix so navigating months never causes vertical layout shift.
 */
export function buildMonthMatrix(
  anchorDateKey: string,
  todayDateKey: string,
  weekStartsOn: 0 | 1 = 1,
): MonthGridCell[][] {
  const { year, month } = parseDateKey(anchorDateKey);
  const firstOfMonth = buildDateKey(year, month, 1);
  const firstWd = getWeekdayOfDateKey(firstOfMonth);
  const leadDays = (firstWd - weekStartsOn + 7) % 7;
  const gridStart = addDaysToDateKey(firstOfMonth, -leadDays);

  const weeks: MonthGridCell[][] = [];
  for (let w = 0; w < 6; w += 1) {
    const row: MonthGridCell[] = [];
    for (let d = 0; d < 7; d += 1) {
      const dateKey = addDaysToDateKey(gridStart, w * 7 + d);
      const parsed = parseDateKey(dateKey);
      row.push({
        dateKey,
        dayOfMonth: parsed.day,
        inCurrentMonth: parsed.year === year && parsed.month === month,
        isToday: dateKey === todayDateKey,
        weekday: (weekStartsOn + d) % 7,
      });
    }
    weeks.push(row);
  }
  return weeks;
}

/**
 * Computes the API query window [start, end] (YYYY-MM-DD) for the active view with a 1-day TZ safety buffer.
 */
export function getViewQueryWindow(
  view: CalendarViewMode,
  anchorDateKey: string,
  weekStartsOn: 0 | 1 = 1,
): { start: string; end: string } {
  if (view === "month") {
    const weeks = buildMonthMatrix(anchorDateKey, anchorDateKey, weekStartsOn);
    return {
      start: addDaysToDateKey(weeks[0][0].dateKey, -1),
      end: addDaysToDateKey(weeks[5][6].dateKey, 2),
    };
  }
  if (view === "week") {
    const week = buildWeekDates(anchorDateKey, weekStartsOn);
    return {
      start: addDaysToDateKey(week[0], -1),
      end: addDaysToDateKey(week[6], 2),
    };
  }
  if (view === "day") {
    return {
      start: addDaysToDateKey(anchorDateKey, -1),
      end: addDaysToDateKey(anchorDateKey, 2),
    };
  }
  // Agenda shows 30 days forward from anchor
  return {
    start: addDaysToDateKey(anchorDateKey, -1),
    end: addDaysToDateKey(anchorDateKey, 31),
  };
}

/**
 * Resolves inclusive [startDateKey, endDateKeyInclusive] for any occurrence in `displayTz`.
 */
export function getOccurrenceDateSpan(
  occ: EventOccurrence,
  displayTz: string,
): { startDate: string; endDateInclusive: string; isMultiDay: boolean } {
  if (occ.is_all_day) {
    const startDate =
      occ.start_date?.slice(0, 10) ||
      occ.start_local?.slice(0, 10) ||
      formatDateKeyInTz(new Date(occ.start_utc), displayTz);
    const rawEnd = occ.end_date?.slice(0, 10) || occ.end_local?.slice(0, 10);
    let endDateInclusive = startDate;
    if (rawEnd) {
      // RFC 5545 all-day end_date is exclusive [start, end)
      const prev = addDaysToDateKey(rawEnd, -1);
      endDateInclusive = compareDateKeys(prev, startDate) >= 0 ? prev : startDate;
    }
    return {
      startDate,
      endDateInclusive,
      isMultiDay: compareDateKeys(endDateInclusive, startDate) > 0,
    };
  }

  const startDt = new Date(occ.start_utc);
  const endDt = new Date(occ.end_utc);
  const startDate = formatDateKeyInTz(startDt, displayTz);
  // Subtract 1ms from endDt so an event ending exactly at 00:00 midnight doesn't bleed into the next day
  const adjustedEnd = endDt.getTime() > startDt.getTime() ? new Date(endDt.getTime() - 1) : startDt;
  const endDateInclusive = formatDateKeyInTz(adjustedEnd, displayTz);
  return {
    startDate,
    endDateInclusive,
    isMultiDay: compareDateKeys(endDateInclusive, startDate) > 0,
  };
}

export function isAllDayOrMultiDay(occ: EventOccurrence, displayTz: string): boolean {
  if (occ.is_all_day) return true;
  return getOccurrenceDateSpan(occ, displayTz).isMultiDay;
}

/**
 * Greedy interval bar packing for all-day & multi-day banners across a row of date keys (e.g. 7-day week or 1-day row).
 * Bars are sorted by earliest start, then longest span first, then title for deterministic layout.
 * Overflowing lanes >= `maxVisibleRows` are tallied per column for `+N more` triggers.
 */
export function packAllDayBars(
  occurrences: ReadonlyArray<EventOccurrence>,
  columnDateKeys: ReadonlyArray<string>,
  displayTz: string,
  maxVisibleRows = 3,
): PackedAllDayResult {
  const numCols = columnDateKeys.length;
  const overflowByCol = Array.from({ length: numCols }, () => 0);
  const barsByCol: EventOccurrence[][] = Array.from({ length: numCols }, () => []);
  if (numCols === 0) {
    return { visibleBars: [], allBars: [], overflowByCol, barsByCol, laneCount: 0 };
  }

  const rowStart = columnDateKeys[0];
  const rowEnd = columnDateKeys[numCols - 1];

  interface RawSegment {
    occurrence: EventOccurrence;
    startCol: number;
    endCol: number;
    span: number;
    continuesBefore: boolean;
    continuesAfter: boolean;
  }

  const segments: RawSegment[] = [];
  for (const occ of occurrences) {
    const spanInfo = getOccurrenceDateSpan(occ, displayTz);
    if (compareDateKeys(spanInfo.endDateInclusive, rowStart) < 0) continue;
    if (compareDateKeys(spanInfo.startDate, rowEnd) > 0) continue;

    const continuesBefore = compareDateKeys(spanInfo.startDate, rowStart) < 0;
    const continuesAfter = compareDateKeys(spanInfo.endDateInclusive, rowEnd) > 0;
    const clampedStart = continuesBefore ? rowStart : spanInfo.startDate;
    const clampedEnd = continuesAfter ? rowEnd : spanInfo.endDateInclusive;

    const startCol = Math.max(0, Math.min(numCols - 1, diffDateKeys(rowStart, clampedStart)));
    const endCol = Math.max(startCol, Math.min(numCols - 1, diffDateKeys(rowStart, clampedEnd)));

    segments.push({
      occurrence: occ,
      startCol,
      endCol,
      span: endCol - startCol + 1,
      continuesBefore,
      continuesAfter,
    });
  }

  segments.sort(
    (a, b) =>
      a.startCol - b.startCol ||
      b.span - a.span ||
      (a.occurrence.is_all_day === b.occurrence.is_all_day
        ? 0
        : a.occurrence.is_all_day
          ? -1
          : 1) ||
      a.occurrence.start_utc.localeCompare(b.occurrence.start_utc) ||
      a.occurrence.title.localeCompare(b.occurrence.title),
  );

  // Track the furthest occupied column for each horizontal lane
  const laneEndCol: number[] = [];
  const allBars: PackedBarSegment[] = [];

  for (const seg of segments) {
    let assignedLane = -1;
    for (let i = 0; i < laneEndCol.length; i += 1) {
      if (laneEndCol[i] < seg.startCol) {
        assignedLane = i;
        laneEndCol[i] = seg.endCol;
        break;
      }
    }
    if (assignedLane === -1) {
      assignedLane = laneEndCol.length;
      laneEndCol.push(seg.endCol);
    }

    const packed: PackedBarSegment = {
      occurrence: seg.occurrence,
      startCol: seg.startCol,
      span: seg.span,
      lane: assignedLane,
      continuesBefore: seg.continuesBefore,
      continuesAfter: seg.continuesAfter,
    };
    allBars.push(packed);

    for (let c = seg.startCol; c <= seg.endCol; c += 1) {
      barsByCol[c].push(seg.occurrence);
      if (assignedLane >= maxVisibleRows) {
        overflowByCol[c] += 1;
      }
    }
  }

  const visibleBars = allBars.filter((bar) => bar.lane < maxVisibleRows);
  return {
    visibleBars,
    allBars,
    overflowByCol,
    barsByCol,
    laneCount: Math.min(laneEndCol.length, maxVisibleRows),
  };
}

/**
 * Sweep-line greedy column layout for overlapping timed events on a single day (Google Calendar compact style).
 * 1. Filters single-day timed occurrences intersecting `dateKey`.
 * 2. Partitions into connected overlap clusters.
 * 3. Greedily assigns the earliest free column per event in each cluster.
 * 4. Expands each event rightward (`colSpan`) into any adjacent free columns for its time interval.
 */
export function layoutTimedEventsForDay(
  occurrences: ReadonlyArray<EventOccurrence>,
  dateKey: string,
  displayTz: string,
  minVisualMinutes = 25,
): PositionedTimedEvent[] {
  interface TimedItem {
    occurrence: EventOccurrence;
    startMin: number;
    endMin: number;
    visualEndMin: number;
    colIndex: number;
  }

  const items: TimedItem[] = [];
  for (const occ of occurrences) {
    if (occ.is_all_day) continue;
    const span = getOccurrenceDateSpan(occ, displayTz);
    if (span.isMultiDay) continue; // Multi-day events live in the sticky top bar
    if (span.startDate !== dateKey) continue;

    const startDt = new Date(occ.start_utc);
    const endDt = new Date(occ.end_utc);
    if (Number.isNaN(startDt.getTime()) || Number.isNaN(endDt.getTime())) continue;

    const startMin = getTimeMinutesInTz(startDt, displayTz);
    const rawDuration = Math.max(0, Math.round((endDt.getTime() - startDt.getTime()) / 60_000));
    const endMin = Math.min(1440, Math.max(startMin, startMin + rawDuration));
    const visualEndMin = Math.min(1440, Math.max(endMin, startMin + minVisualMinutes));

    items.push({
      occurrence: occ,
      startMin,
      endMin,
      visualEndMin,
      colIndex: 0,
    });
  }

  if (items.length === 0) return [];

  items.sort(
    (a, b) =>
      a.startMin - b.startMin ||
      b.visualEndMin - a.visualEndMin ||
      a.occurrence.title.localeCompare(b.occurrence.title),
  );

  // Partition into connected overlap clusters
  const clusters: TimedItem[][] = [];
  let currentCluster: TimedItem[] = [];
  let clusterMaxEnd = -1;

  for (const item of items) {
    if (currentCluster.length === 0 || item.startMin < clusterMaxEnd) {
      currentCluster.push(item);
      if (item.visualEndMin > clusterMaxEnd) clusterMaxEnd = item.visualEndMin;
    } else {
      clusters.push(currentCluster);
      currentCluster = [item];
      clusterMaxEnd = item.visualEndMin;
    }
  }
  if (currentCluster.length > 0) clusters.push(currentCluster);

  const positioned: PositionedTimedEvent[] = [];

  for (const cluster of clusters) {
    // Sweep-line greedy column assignment
    const colEndTimes: number[] = [];
    for (const item of cluster) {
      let assigned = -1;
      for (let c = 0; c < colEndTimes.length; c += 1) {
        if (colEndTimes[c] <= item.startMin) {
          assigned = c;
          colEndTimes[c] = item.visualEndMin;
          break;
        }
      }
      if (assigned === -1) {
        assigned = colEndTimes.length;
        colEndTimes.push(item.visualEndMin);
      }
      item.colIndex = assigned;
    }

    const colCount = Math.max(1, colEndTimes.length);

    // Expand rightward into adjacent unoccupied columns
    for (const item of cluster) {
      let colSpan = 1;
      for (let nextCol = item.colIndex + 1; nextCol < colCount; nextCol += 1) {
        const collides = cluster.some(
          (other) =>
            other !== item &&
            other.colIndex === nextCol &&
            other.startMin < item.visualEndMin &&
            other.visualEndMin > item.startMin,
        );
        if (collides) break;
        colSpan += 1;
      }

      const topPct = (item.startMin / 1440) * 100;
      const heightPct = Math.max(
        ((item.visualEndMin - item.startMin) / 1440) * 100,
        (minVisualMinutes / 1440) * 100,
      );
      const leftPct = (item.colIndex / colCount) * 100;
      const widthPct = (colSpan / colCount) * 100;

      positioned.push({
        occurrence: item.occurrence,
        startMin: item.startMin,
        endMin: item.endMin,
        topPct,
        heightPct,
        colIndex: item.colIndex,
        colCount,
        colSpan,
        leftPct,
        widthPct,
      });
    }
  }

  return positioned;
}

/**
 * Groups occurrences chronologically by date key for Agenda view (all-day events first within each date).
 */
export function groupOccurrencesByDate(
  occurrences: ReadonlyArray<EventOccurrence>,
  displayTz: string,
  fromDateKey?: string,
  toDateKey?: string,
): AgendaDateGroup[] {
  const byDate = new Map<string, EventOccurrence[]>();

  for (const occ of occurrences) {
    const span = getOccurrenceDateSpan(occ, displayTz);
    const startKey =
      fromDateKey && compareDateKeys(span.startDate, fromDateKey) < 0
        ? fromDateKey
        : span.startDate;
    const endKey =
      toDateKey && compareDateKeys(span.endDateInclusive, toDateKey) > 0
        ? toDateKey
        : span.endDateInclusive;
    if (compareDateKeys(startKey, endKey) > 0) continue;

    // Limit multi-day expansion in agenda to 60 days to guard against extreme spans
    let cursor = startKey;
    for (let step = 0; step < 60 && compareDateKeys(cursor, endKey) <= 0; step += 1) {
      const bucket = byDate.get(cursor) ?? [];
      bucket.push(occ);
      byDate.set(cursor, bucket);
      cursor = addDaysToDateKey(cursor, 1);
    }
  }

  const keys = [...byDate.keys()].sort(compareDateKeys);
  return keys.map((dateKey) => {
    const list = byDate.get(dateKey) ?? [];
    list.sort(
      (a, b) =>
        (a.is_all_day === b.is_all_day ? 0 : a.is_all_day ? -1 : 1) ||
        a.start_utc.localeCompare(b.start_utc) ||
        a.title.localeCompare(b.title),
    );
    return { dateKey, occurrences: list };
  });
}

/**
 * Computes the UTC offset in milliseconds for `utcDate` in `timeZone` (positive for east of UTC, e.g. Asia/Shanghai = +28800000).
 */
function getTimeZoneOffsetMs(utcDate: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: normalizeTimeZone(timeZone),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(utcDate);
  let y = 1970;
  let m = 1;
  let d = 1;
  let h = 0;
  let min = 0;
  let sec = 0;
  for (const p of parts) {
    if (p.type === "year") y = Number.parseInt(p.value, 10);
    else if (p.type === "month") m = Number.parseInt(p.value, 10);
    else if (p.type === "day") d = Number.parseInt(p.value, 10);
    else if (p.type === "hour") h = Number.parseInt(p.value, 10) % 24;
    else if (p.type === "minute") min = Number.parseInt(p.value, 10);
    else if (p.type === "second") sec = Number.parseInt(p.value, 10);
  }
  const asUtc = Date.UTC(y, m - 1, d, h, min, sec);
  return asUtc - utcDate.getTime();
}

/**
 * Converts a YYYY-MM-DD + HH:mm wall-clock time in `timeZone` into an ISO-8601 RFC3339 UTC timestamp
 * (or returns plain YYYY-MM-DD for all-day events). Two-pass solver handles DST transitions cleanly.
 */
export function buildFormIsoTimestamp(
  dateKey: string,
  timeHHMM: string,
  isAllDay: boolean,
  timeZone?: string,
): string {
  if (isAllDay) return dateKey;
  const { year, month, day } = parseDateKey(dateKey);
  const [rawH, rawM] = timeHHMM.split(":");
  const h = Math.max(0, Math.min(23, Number.parseInt(rawH || "9", 10) || 0));
  const m = Math.max(0, Math.min(59, Number.parseInt(rawM || "0", 10) || 0));
  const tz = normalizeTimeZone(timeZone);
  const guessUtc = Date.UTC(year, month - 1, day, h, m, 0, 0);
  const off1 = getTimeZoneOffsetMs(new Date(guessUtc), tz);
  const pass1 = guessUtc - off1;
  const off2 = getTimeZoneOffsetMs(new Date(pass1), tz);
  return new Date(guessUtc - off2).toISOString();
}

export function extractLocalFormParts(
  isoOrDate: string,
  timeZone: string,
  isAllDay: boolean,
): { date: string; time: string } {
  if (isAllDay) {
    return { date: isoOrDate.slice(0, 10), time: "09:00" };
  }
  const d = new Date(isoOrDate);
  if (Number.isNaN(d.getTime())) {
    return { date: formatDateKeyInTz(new Date(), timeZone), time: "09:00" };
  }
  const date = formatDateKeyInTz(d, timeZone);
  const mins = getTimeMinutesInTz(d, timeZone);
  return {
    date,
    time: `${pad2(Math.floor(mins / 60))}:${pad2(mins % 60)}`,
  };
}

/**
 * Resolves the event ID to mutate/delete for a given recurrence scope.
 * For overridden occurrences (`master_event_id` set), series-wide or split mutations
 * (`"series"` / `"this_and_following"`) must target the master series rather than the override row.
 */
export function resolveRecurringMutationTargetId(
  occ: Pick<EventOccurrence, "event_id" | "master_event_id" | "is_recurring">,
  scope?: CalendarRecurrenceScope,
): string {
  if (
    (scope === "series" || scope === "this_and_following") &&
    occ.master_event_id &&
    occ.master_event_id.trim().length > 0
  ) {
    return occ.master_event_id;
  }
  return occ.event_id;
}

/**
 * Pure horizon heatmap, 24h timeline collision layout, and mechanical clock geometry helpers
 * for FDBase NSH CalendarView. Zero UI side effects; 100% deterministic and unit-testable.
 */
import type {
  CalendarDensityBucket,
  CalendarEventOccurrence,
} from "../../lib/types";
import {
  addDays,
  formatLocalDateKey,
  pad2,
  parseLocalDateKey,
  startOfWeekMonday,
} from "./calendarModel";

export const WEEKDAY_NARROW_ZH = ["一", "二", "三", "四", "五", "六", "日"] as const;
export const WEEKDAY_NARROW_EN = ["M", "T", "W", "T", "F", "S", "S"] as const;
export const MONTH_SHORT_ZH = [
  "1月",
  "2月",
  "3月",
  "4月",
  "5月",
  "6月",
  "7月",
  "8月",
  "9月",
  "10月",
  "11月",
  "12月",
] as const;
export const MONTH_SHORT_EN = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

export interface YearMonthCell {
  key: string;
  dateKey?: string;
  day?: number;
  isPad: boolean;
  isToday: boolean;
}

export interface YearMonthGrid {
  monthIndex: number;
  monthKey: string;
  label: string;
  cells: YearMonthCell[];
}

export interface PositionedTimelineEvent {
  occurrence: CalendarEventOccurrence;
  startMinutes: number;
  endMinutes: number;
  durationMinutes: number;
  column: number;
  totalColumns: number;
}

/** 1-indexed day of year (1..366). */
export function getDayOfYear(date: Date = new Date()): number {
  const start = new Date(date.getFullYear(), 0, 1, 0, 0, 0, 0);
  const current = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0);
  return Math.floor((current.getTime() - start.getTime()) / 86_400_000) + 1;
}

/** Total days in the given Gregorian year (365 or 366). */
export function getDaysInYear(year: number): number {
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return isLeap ? 366 : 365;
}

/** Builds 12 Monday-first month cell arrays for the Year heatmap and Year panorama. */
export function buildYearMonthGrids(
  year: number,
  isZh: boolean,
  today: Date = new Date(),
): YearMonthGrid[] {
  const todayKey = formatLocalDateKey(today);
  const labels = isZh ? MONTH_SHORT_ZH : MONTH_SHORT_EN;

  return Array.from({ length: 12 }, (_, m) => {
    const monthKey = `${year}-${pad2(m + 1)}`;
    const daysCount = new Date(year, m + 1, 0).getDate();
    const firstDow = new Date(year, m, 1).getDay(); // 0=Sun..6=Sat
    const lead = (firstDow + 6) % 7; // Monday-first

    const cells: YearMonthCell[] = [];
    for (let p = 0; p < lead; p += 1) {
      cells.push({ key: `pad-${m}-${p}`, isPad: true, isToday: false });
    }
    for (let d = 1; d <= daysCount; d += 1) {
      const dateKey = `${monthKey}-${pad2(d)}`;
      cells.push({
        key: dateKey,
        dateKey,
        day: d,
        isPad: false,
        isToday: dateKey === todayKey,
      });
    }
    return {
      monthIndex: m,
      monthKey,
      label: labels[m],
      cells,
    };
  });
}

/** Builds a `YYYY-MM-DD -> count` map from server density buckets, falling back to occurrences. */
export function buildDailyDensityMap(
  buckets: readonly CalendarDensityBucket[],
  fallbackOccurrences: readonly CalendarEventOccurrence[],
): Map<string, number> {
  const map = new Map<string, number>();
  for (const b of buckets) {
    if (b.event_count > 0) {
      map.set(b.date, (map.get(b.date) ?? 0) + b.event_count);
    }
  }
  if (map.size > 0) return map;

  for (const occ of fallbackOccurrences) {
    if (occ.status === "cancelled") continue;
    const key = occ.all_day
      ? occ.starts_at.slice(0, 10)
      : formatLocalDateKey(new Date(occ.starts_at));
    map.set(key, (map.get(key) ?? 0) + 1);
  }
  return map;
}

/** Builds a `YYYY-MM-DD_HH -> count` map from hourly density buckets, falling back to occurrences. */
export function buildHourlyDensityMap(
  buckets: readonly CalendarDensityBucket[],
  fallbackOccurrences: readonly CalendarEventOccurrence[],
): Map<string, number> {
  const map = new Map<string, number>();
  for (const b of buckets) {
    if (typeof b.hour === "number" && b.event_count > 0) {
      const k = `${b.date}_${b.hour}`;
      map.set(k, (map.get(k) ?? 0) + b.event_count);
    }
  }
  if (map.size > 0) return map;

  for (const occ of fallbackOccurrences) {
    if (occ.status === "cancelled" || occ.all_day) continue;
    const start = new Date(occ.starts_at);
    const rawEnd = new Date(occ.ends_at);
    if (Number.isNaN(start.getTime())) continue;
    const endMs =
      !Number.isNaN(rawEnd.getTime()) && rawEnd.getTime() > start.getTime()
        ? rawEnd.getTime()
        : start.getTime() + 30 * 60_000;
    let cursor = start.getTime();
    let guard = 0;
    while (cursor < endMs && guard < 48) {
      const d = new Date(cursor);
      const k = `${formatLocalDateKey(d)}_${d.getHours()}`;
      map.set(k, (map.get(k) ?? 0) + 1);
      const nextHour = new Date(
        d.getFullYear(),
        d.getMonth(),
        d.getDate(),
        d.getHours() + 1,
        0,
        0,
        0,
      ).getTime();
      cursor = nextHour > cursor ? nextHour : cursor + 3_600_000;
      guard += 1;
    }
  }
  return map;
}

/** Warm coral/ember 5-step heatmap fill for micro-dots (Year) and micro-bars (Week). */
export function heatmapCellBgClass(count: number): string {
  if (count <= 0) return "bg-tint-group";
  if (count === 1) return "bg-dot-failed/25";
  if (count === 2) return "bg-dot-failed/45";
  if (count <= 4) return "bg-dot-failed/70";
  return "bg-dot-failed";
}

/** Warm coral/ember tile fill + legible ink for Month mini-carpet and Year panorama tiles. */
export function heatmapTileClasses(count: number): { bg: string; text: string } {
  if (count <= 0) return { bg: "bg-transparent hover:bg-tint-field", text: "text-ink-secondary" };
  if (count === 1) return { bg: "bg-dot-failed/15 hover:bg-dot-failed/25", text: "text-foreground" };
  if (count === 2) return { bg: "bg-dot-failed/30 hover:bg-dot-failed/40", text: "text-foreground" };
  if (count <= 4) return { bg: "bg-dot-failed/55 hover:bg-dot-failed/65", text: "text-foreground" };
  return { bg: "bg-dot-failed hover:bg-dot-failed/90", text: "text-primary-foreground" };
}

/** Subtle warm density wash for full-size Month grid cells (keeps event pills crisp and readable). */
export function monthCellDensityBgClass(count: number, inCurrentMonth: boolean): string {
  if (!inCurrentMonth) return "bg-background";
  if (count <= 0) return "bg-surface/65";
  if (count === 1) return "bg-dot-failed/5";
  if (count <= 3) return "bg-dot-failed/10";
  return "bg-dot-failed/15";
}

/** Computes RFC 3339 UTC bounds covering the entire calendar year (with 7-day buffer). */
export function getYearDensityRange(year: number): { start: string; end: string } {
  const start = new Date(year, 0, 1, 0, 0, 0, 0);
  const end = new Date(year + 1, 0, 1, 0, 0, 0, 0);
  return { start: start.toISOString(), end: end.toISOString() };
}

/** Computes RFC 3339 UTC bounds covering the Monday-Sunday week around `anchorDate`. */
export function getWeekDensityRange(anchorDate: Date): { start: string; end: string } {
  const start = startOfWeekMonday(anchorDate);
  const end = addDays(start, 7);
  return { start: start.toISOString(), end: end.toISOString() };
}

/**
 * Computes vertical minutes (`0..1440`) and horizontal collision columns
 * for timed (non-all-day) occurrences touching `dateKey`.
 */
export function layoutDayTimedOccurrences(
  occurrences: readonly CalendarEventOccurrence[],
  dateKey: string,
): PositionedTimelineEvent[] {
  const dayStartDate = parseLocalDateKey(dateKey);
  const dayStart = dayStartDate.getTime();
  const dayEnd = addDays(dayStartDate, 1).getTime();

  const items: Array<{
    occurrence: CalendarEventOccurrence;
    startMinutes: number;
    endMinutes: number;
    durationMinutes: number;
  }> = [];

  for (const occ of occurrences) {
    if (occ.all_day) continue;
    const rawStart = Date.parse(occ.starts_at);
    const rawEnd = Date.parse(occ.ends_at);
    if (!Number.isFinite(rawStart)) continue;
    const safeEnd =
      !Number.isFinite(rawEnd) || rawEnd <= rawStart ? rawStart + 30 * 60_000 : rawEnd;
    if (safeEnd <= dayStart || rawStart >= dayEnd) continue;

    const clampedStart = Math.max(rawStart, dayStart);
    const clampedEnd = Math.min(safeEnd, dayEnd);
    const startMinutes = (clampedStart - dayStart) / 60_000;
    const endMinutes = Math.min(1440, Math.max(startMinutes + 22, (clampedEnd - dayStart) / 60_000));
    items.push({
      occurrence: occ,
      startMinutes,
      endMinutes,
      durationMinutes: endMinutes - startMinutes,
    });
  }

  items.sort((a, b) =>
    a.startMinutes !== b.startMinutes ? a.startMinutes - b.startMinutes : b.endMinutes - a.endMinutes,
  );

  const results: PositionedTimelineEvent[] = [];
  let cluster: typeof items = [];
  let clusterEnd = -1;

  const flushCluster = () => {
    if (cluster.length === 0) return;
    const colEnds: number[] = [];
    const assigned: Array<{ item: (typeof items)[number]; column: number }> = [];

    for (const item of cluster) {
      let col = colEnds.findIndex((end) => end <= item.startMinutes);
      if (col === -1) {
        col = colEnds.length;
        colEnds.push(item.endMinutes);
      } else {
        colEnds[col] = item.endMinutes;
      }
      assigned.push({ item, column: col });
    }

    const totalColumns = Math.max(1, colEnds.length);
    for (const entry of assigned) {
      results.push({
        occurrence: entry.item.occurrence,
        startMinutes: entry.item.startMinutes,
        endMinutes: entry.item.endMinutes,
        durationMinutes: entry.item.durationMinutes,
        column: entry.column,
        totalColumns,
      });
    }
    cluster = [];
    clusterEnd = -1;
  };

  for (const item of items) {
    if (cluster.length > 0 && item.startMinutes >= clusterEnd) {
      flushCluster();
    }
    cluster.push(item);
    clusterEnd = Math.max(clusterEnd, item.endMinutes);
  }
  flushCluster();

  return results;
}

/** Computes total scheduled busy hours (rounded to 1 decimal) for a day's occurrences. */
export function sumDayScheduledHours(
  occurrences: readonly CalendarEventOccurrence[],
  dateKey: string,
): string {
  const dayStart = parseLocalDateKey(dateKey).getTime();
  const dayEnd = addDays(parseLocalDateKey(dateKey), 1).getTime();
  let totalMinutes = 0;
  for (const occ of occurrences) {
    if (occ.status === "cancelled" || occ.all_day) continue;
    const s = Date.parse(occ.starts_at);
    const e = Date.parse(occ.ends_at);
    if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) continue;
    const clampedS = Math.max(s, dayStart);
    const clampedE = Math.min(e, dayEnd);
    if (clampedE > clampedS) {
      totalMinutes += (clampedE - clampedS) / 60_000;
    }
  }
  const hours = totalMinutes / 60;
  return hours % 1 === 0 ? String(hours) : hours.toFixed(1);
}

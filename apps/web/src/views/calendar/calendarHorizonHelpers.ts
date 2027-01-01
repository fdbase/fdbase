import type {
  CalendarDensityBucket,
  CalendarEventOccurrence,
} from '../../api/types';
import {
  addDaysLocal,
  pad2,
  startOfWeekMonday,
  toDateKey,
} from './calendarDateHelpers';

export const WEEKDAY_NARROW_ZH = [
  '一',
  '二',
  '三',
  '四',
  '五',
  '六',
  '日',
] as const;

export const MONTH_SHORT_ZH = [
  '1月',
  '2月',
  '3月',
  '4月',
  '5月',
  '6月',
  '7月',
  '8月',
  '9月',
  '10月',
  '11月',
  '12月',
] as const;

export type HeatLevel = 0 | 1 | 2 | 3 | 4;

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

export function getDayOfYear(date: Date = new Date()): number {
  const start = new Date(date.getFullYear(), 0, 1, 0, 0, 0, 0);
  const current = new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
    0,
    0,
    0,
    0,
  );
  return Math.floor((current.getTime() - start.getTime()) / 86_400_000) + 1;
}

export function heatLevel(count: number): HeatLevel {
  if (count <= 0) return 0;
  if (count === 1) return 1;
  if (count === 2) return 2;
  if (count <= 4) return 3;
  return 4;
}

export function buildYearMonthGrids(
  year: number,
  todayKey: string,
): YearMonthGrid[] {
  return Array.from({ length: 12 }, (_, m) => {
    const monthKey = `${year}-${pad2(m + 1)}`;
    const daysCount = new Date(year, m + 1, 0).getDate();
    const firstDow = new Date(year, m, 1).getDay();
    const lead = (firstDow + 6) % 7;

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
      label: MONTH_SHORT_ZH[m],
      cells,
    };
  });
}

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
    if (occ.status === 'cancelled') continue;
    const key = occ.all_day
      ? occ.starts_at.slice(0, 10)
      : toDateKey(new Date(occ.starts_at));
    map.set(key, (map.get(key) ?? 0) + 1);
  }
  return map;
}

export function buildHourlyDensityMap(
  buckets: readonly CalendarDensityBucket[],
  fallbackOccurrences: readonly CalendarEventOccurrence[],
): Map<string, number> {
  const map = new Map<string, number>();
  for (const b of buckets) {
    if (typeof b.hour === 'number' && b.event_count > 0) {
      const k = `${b.date}_${b.hour}`;
      map.set(k, (map.get(k) ?? 0) + b.event_count);
    }
  }
  if (map.size > 0) return map;

  for (const occ of fallbackOccurrences) {
    if (occ.status === 'cancelled' || occ.all_day) continue;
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
      const k = `${toDateKey(d)}_${d.getHours()}`;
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

export function getYearDensityRange(year: number): {
  startIso: string;
  endIso: string;
} {
  const start = new Date(year, 0, 1, 0, 0, 0, 0);
  const end = new Date(year + 1, 0, 1, 0, 0, 0, 0);
  return { startIso: start.toISOString(), endIso: end.toISOString() };
}

export function getWeekDensityRange(anchorDate: Date): {
  startIso: string;
  endIso: string;
} {
  const start = startOfWeekMonday(anchorDate);
  const end = addDaysLocal(start, 7);
  return { startIso: start.toISOString(), endIso: end.toISOString() };
}

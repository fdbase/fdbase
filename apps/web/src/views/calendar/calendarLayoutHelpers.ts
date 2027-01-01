import type { CalendarConflict, CalendarEventOccurrence } from '../../api/types';
import {
  addDaysLocal,
  getOccurrenceDateKeys,
  parseDateKey,
  resolveInclusiveDateBounds,
  toDateKey,
  toLocalDateInput,
  toLocalDateTimeInput,
} from './calendarDateHelpers';

export function occurrenceKey(
  occ: Pick<CalendarEventOccurrence, 'event_id' | 'starts_at'>,
): string {
  return `${occ.event_id}::${occ.starts_at}`;
}

export function buildConflictingOccurrenceKeys(
  conflicts: readonly CalendarConflict[],
): Set<string> {
  const keys = new Set<string>();
  for (const conflict of conflicts) {
    keys.add(occurrenceKey(conflict.event_a));
    keys.add(occurrenceKey(conflict.event_b));
  }
  return keys;
}

export function groupOccurrencesByDay(
  occurrences: readonly CalendarEventOccurrence[],
  clampRange?: { start: Date; end: Date },
): Map<string, CalendarEventOccurrence[]> {
  const map = new Map<string, CalendarEventOccurrence[]>();
  for (const occ of occurrences) {
    const dayKeys = getOccurrenceDateKeys(occ, clampRange);
    for (const key of dayKeys) {
      const list = map.get(key);
      if (list) {
        list.push(occ);
      } else {
        map.set(key, [occ]);
      }
    }
  }
  for (const list of map.values()) {
    list.sort((a, b) => {
      if (a.all_day !== b.all_day) return a.all_day ? -1 : 1;
      const diff = Date.parse(a.starts_at) - Date.parse(b.starts_at);
      if (diff !== 0) return diff;
      return a.title.localeCompare(b.title);
    });
  }
  return map;
}

export interface TimelinePositionedOccurrence {
  occurrence: CalendarEventOccurrence;
  startMinutes: number;
  endMinutes: number;
  durationMinutes: number;
  column: number;
  totalColumns: number;
}

/**
 * Computes vertical minutes (`0..1440`) and horizontal collision columns
 * for timed (non-all-day) occurrences on a specific calendar day.
 */
export function layoutDayTimedOccurrences(
  occurrences: readonly CalendarEventOccurrence[],
  dayDate: Date,
): TimelinePositionedOccurrence[] {
  const dayStart = new Date(
    dayDate.getFullYear(),
    dayDate.getMonth(),
    dayDate.getDate(),
    0,
    0,
    0,
    0,
  ).getTime();
  const dayEnd = dayStart + 24 * 60 * 60 * 1000;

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
    if (Number.isNaN(rawStart)) continue;
    const safeEnd =
      Number.isNaN(rawEnd) || rawEnd <= rawStart
        ? rawStart + 30 * 60 * 1000
        : rawEnd;
    if (safeEnd <= dayStart || rawStart >= dayEnd) continue;

    const clampedStart = Math.max(rawStart, dayStart);
    const clampedEnd = Math.min(safeEnd, dayEnd);
    const startMinutes = (clampedStart - dayStart) / 60000;
    const endMinutes = Math.max(
      startMinutes + 20,
      (clampedEnd - dayStart) / 60000,
    );
    items.push({
      occurrence: occ,
      startMinutes,
      endMinutes: Math.min(1440, endMinutes),
      durationMinutes: Math.min(1440, endMinutes) - startMinutes,
    });
  }

  items.sort((a, b) => {
    if (a.startMinutes !== b.startMinutes) return a.startMinutes - b.startMinutes;
    return b.endMinutes - a.endMinutes;
  });

  const results: TimelinePositionedOccurrence[] = [];
  let cluster: typeof items = [];
  let clusterEnd = -1;

  const flushCluster = () => {
    if (cluster.length === 0) return;
    const colEnds: number[] = [];
    const assigned: Array<{
      item: (typeof items)[number];
      column: number;
    }> = [];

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

export function eventToFormInputs(
  startsAt: string,
  endsAt: string,
  allDay: boolean,
): { startsAtLocal: string; endsAtLocal: string } {
  if (allDay) {
    const bounds = resolveInclusiveDateBounds(startsAt, endsAt, true);
    if (bounds) {
      return {
        startsAtLocal: toLocalDateInput(bounds.startDay),
        endsAtLocal: toLocalDateInput(bounds.endDay),
      };
    }
    const today = toLocalDateInput(new Date());
    return { startsAtLocal: today, endsAtLocal: today };
  }

  const startDate = new Date(startsAt);
  const endDate = new Date(endsAt);
  const safeStart = Number.isNaN(startDate.getTime()) ? new Date() : startDate;
  const safeEnd =
    Number.isNaN(endDate.getTime()) || endDate.getTime() <= safeStart.getTime()
      ? new Date(safeStart.getTime() + 60 * 60 * 1000)
      : endDate;
  return {
    startsAtLocal: toLocalDateTimeInput(safeStart),
    endsAtLocal: toLocalDateTimeInput(safeEnd),
  };
}

export function toggleAllDayInputs(
  nextAllDay: boolean,
  currentStartsAtLocal: string,
  currentEndsAtLocal: string,
): { startsAtLocal: string; endsAtLocal: string } {
  if (nextAllDay) {
    const startDay = parseDateKey(currentStartsAtLocal.slice(0, 10)) ?? new Date();
    const endDay = parseDateKey(currentEndsAtLocal.slice(0, 10)) ?? startDay;
    const safeEnd = endDay.getTime() < startDay.getTime() ? startDay : endDay;
    return {
      startsAtLocal: toLocalDateInput(startDay),
      endsAtLocal: toLocalDateInput(safeEnd),
    };
  }

  const startDay = parseDateKey(currentStartsAtLocal.slice(0, 10)) ?? new Date();
  const endDay = parseDateKey(currentEndsAtLocal.slice(0, 10)) ?? startDay;
  const startDt = new Date(
    startDay.getFullYear(),
    startDay.getMonth(),
    startDay.getDate(),
    9,
    0,
    0,
  );
  const endDt = new Date(
    endDay.getFullYear(),
    endDay.getMonth(),
    endDay.getDate(),
    10,
    0,
    0,
  );
  const safeEnd =
    endDt.getTime() <= startDt.getTime()
      ? new Date(startDt.getTime() + 60 * 60 * 1000)
      : endDt;
  return {
    startsAtLocal: toLocalDateTimeInput(startDt),
    endsAtLocal: toLocalDateTimeInput(safeEnd),
  };
}

export function buildEventTimestamps(
  allDay: boolean,
  startsAtLocal: string,
  endsAtLocal: string,
): { startsAt: string; endsAt: string } | { error: string } {
  if (allDay) {
    const startDay = parseDateKey(startsAtLocal.slice(0, 10));
    const endDay = parseDateKey(endsAtLocal.slice(0, 10));
    if (!startDay || !endDay) {
      return { error: '请输入有效的开始与结束日期' };
    }
    if (endDay.getTime() < startDay.getTime()) {
      return { error: '结束日期不能早于开始日期' };
    }
    const exclusiveEnd = addDaysLocal(endDay, 1);
    return {
      startsAt: `${toDateKey(startDay)}T00:00:00.000Z`,
      endsAt: `${toDateKey(exclusiveEnd)}T00:00:00.000Z`,
    };
  }

  if (!startsAtLocal.trim() || !endsAtLocal.trim()) {
    return { error: '请填写完整的开始与结束时间' };
  }
  const startDate = new Date(startsAtLocal);
  const endDate = new Date(endsAtLocal);
  if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
    return { error: '开始或结束时间格式无效' };
  }
  if (endDate.getTime() <= startDate.getTime()) {
    return { error: '结束时间必须晚于开始时间' };
  }
  return {
    startsAt: startDate.toISOString(),
    endsAt: endDate.toISOString(),
  };
}

export function parseCommaSeparatedList(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const piece of raw.split(/[,，;\n]+/)) {
    const trimmed = piece.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function isSupportedLinkedUri(uri: string): boolean {
  const trimmed = uri.trim();
  return (
    trimmed.startsWith('fdb://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('http://')
  );
}

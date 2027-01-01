import type {
  CalendarConflict,
  CalendarEventOccurrence,
  CalendarEventStatus,
  CalendarEventTransparency,
} from '../../api/types';

export type CalendarViewMode = 'month' | 'week' | 'day' | 'agenda';

export const WEEKDAY_LABELS = [
  '周一',
  '周二',
  '周三',
  '周四',
  '周五',
  '周六',
  '周日',
] as const;

export const RRULE_PRESET_OPTIONS = [
  { value: '', label: '不重复' },
  { value: 'FREQ=DAILY', label: '每天' },
  { value: 'FREQ=WEEKLY', label: '每周' },
  { value: 'FREQ=MONTHLY', label: '每月' },
  { value: 'FREQ=YEARLY', label: '每年' },
  { value: '__custom__', label: '自定义 RRULE' },
];

export const EVENT_STATUS_OPTIONS: Array<{
  value: CalendarEventStatus;
  label: string;
}> = [
  { value: 'confirmed', label: '已确认' },
  { value: 'tentative', label: '待定' },
  { value: 'cancelled', label: '已取消' },
];

export const EVENT_TRANSPARENCY_OPTIONS: Array<{
  value: CalendarEventTransparency;
  label: string;
}> = [
  { value: 'opaque', label: '忙碌' },
  { value: 'transparent', label: '空闲' },
];

export interface CalendarColorOption {
  value: string;
  label: string;
  cssVar: string;
}

export const CALENDAR_COLOR_PALETTE: readonly CalendarColorOption[] = [
  { value: 'neutral', label: '默认石墨', cssVar: 'var(--accent-fill)' },
  { value: 'blue', label: '湖蓝', cssVar: 'var(--avatar-blue)' },
  { value: 'teal', label: '青碧', cssVar: 'var(--avatar-teal)' },
  { value: 'green', label: '松绿', cssVar: 'var(--avatar-green)' },
  { value: 'purple', label: '靛紫', cssVar: 'var(--avatar-purple)' },
  { value: 'orange', label: '琥珀橙', cssVar: 'var(--avatar-orange)' },
  { value: 'pink', label: '绛红', cssVar: 'var(--avatar-pink)' },
] as const;

const COLOR_VAR_BY_KEY = new Map<string, string>(
  CALENDAR_COLOR_PALETTE.map((item) => [item.value, item.cssVar]),
);

const LEGACY_COLOR_FALLBACKS = [
  'var(--avatar-blue)',
  'var(--avatar-teal)',
  'var(--avatar-green)',
  'var(--avatar-purple)',
  'var(--avatar-orange)',
  'var(--avatar-pink)',
] as const;

export function resolveCalendarColorVar(color?: string | null): string {
  const normalized = (color ?? '').trim().toLowerCase();
  if (!normalized) return 'var(--accent-fill)';
  const direct = COLOR_VAR_BY_KEY.get(normalized);
  if (direct) return direct;
  let hash = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    hash = (hash * 31 + normalized.charCodeAt(i)) >>> 0;
  }
  return LEGACY_COLOR_FALLBACKS[hash % LEGACY_COLOR_FALLBACKS.length];
}

export function normalizeCalendarColorKey(color?: string | null): string {
  const normalized = (color ?? '').trim().toLowerCase();
  if (COLOR_VAR_BY_KEY.has(normalized)) return normalized;
  return 'neutral';
}

export function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function toDateKey(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function parseDateKey(key: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const d = new Date(year, month - 1, day, 0, 0, 0, 0);
  if (
    d.getFullYear() !== year ||
    d.getMonth() !== month - 1 ||
    d.getDate() !== day
  ) {
    return null;
  }
  return d;
}

export function addDaysLocal(d: Date, days: number): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days, 0, 0, 0, 0);
}

export function toLocalDateTimeInput(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function toLocalDateInput(d: Date): string {
  return toDateKey(d);
}

export function formatTimeShort(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatDateTimeCompact(iso: string, allDay = false): string {
  if (allDay) {
    const key = extractAllDayStartDateKey(iso);
    return key ? `${key} 全天` : '全天';
  }
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function weekdayLabelForDate(d: Date): string {
  const idx = d.getDay() === 0 ? 6 : d.getDay() - 1;
  return WEEKDAY_LABELS[idx];
}

export function formatDayHeading(d: Date): string {
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${weekdayLabelForDate(d)}`;
}

export function startOfWeekMonday(date: Date): Date {
  const copy = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const day = copy.getDay();
  const diff = day === 0 ? -6 : 1 - day;
  copy.setDate(copy.getDate() + diff);
  copy.setHours(0, 0, 0, 0);
  return copy;
}

export function formatRangeHeading(
  anchorDate: Date,
  viewMode: CalendarViewMode,
): string {
  if (viewMode === 'month') {
    return `${anchorDate.getFullYear()}年${anchorDate.getMonth() + 1}月`;
  }
  if (viewMode === 'day') {
    return formatDayHeading(anchorDate);
  }
  if (viewMode === 'agenda') {
    const start = new Date(
      anchorDate.getFullYear(),
      anchorDate.getMonth(),
      anchorDate.getDate(),
    );
    const end = addDaysLocal(start, 29);
    return `${start.getFullYear()}/${pad2(start.getMonth() + 1)}/${pad2(start.getDate())} – ${pad2(end.getMonth() + 1)}/${pad2(end.getDate())}`;
  }
  const start = startOfWeekMonday(anchorDate);
  const end = addDaysLocal(start, 6);
  return `${start.getFullYear()}/${pad2(start.getMonth() + 1)}/${pad2(start.getDate())} – ${pad2(end.getMonth() + 1)}/${pad2(end.getDate())}`;
}

export function classifyRrule(rrule: string | null | undefined): {
  preset: string;
  custom: string;
} {
  const trimmed = rrule?.trim() ?? '';
  if (!trimmed) return { preset: '', custom: '' };
  if (
    trimmed === 'FREQ=DAILY' ||
    trimmed === 'FREQ=WEEKLY' ||
    trimmed === 'FREQ=MONTHLY' ||
    trimmed === 'FREQ=YEARLY'
  ) {
    return { preset: trimmed, custom: '' };
  }
  return { preset: '__custom__', custom: trimmed };
}

export function resolveRruleValue(
  preset: string,
  custom: string,
): string | null {
  if (preset === '__custom__') {
    return custom.trim() || null;
  }
  return preset || null;
}

/**
 * Matches UTC midnight (`YYYY-MM-DDT00:00:00Z` / `.000Z`) or bare date (`YYYY-MM-DD`)
 * or explicit-offset midnight (`YYYY-MM-DDT00:00:00+08:00`) so all-day dates
 * never shift -1 day in negative UTC offsets.
 */
const ISO_MIDNIGHT_DATE_RE =
  /^(\d{4}-\d{2}-\d{2})(?:T00:00:00(?:\.0+)?(?:Z|[+-]\d{2}:\d{2})?)?$/i;

const ISO_DATE_PREFIX_RE = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}):(\d{2}):(\d{2}))?/;

export function extractAllDayStartDateKey(iso: string): string | null {
  const trimmed = iso.trim();
  const midnightMatch = ISO_MIDNIGHT_DATE_RE.exec(trimmed);
  if (midnightMatch) {
    return midnightMatch[1];
  }
  const d = new Date(trimmed);
  if (Number.isNaN(d.getTime())) return null;
  return toDateKey(d);
}

/**
 * Converts an event's `(starts_at, ends_at, all_day)` into inclusive local
 * calendar start/end date keys.
 *
 * All-day exclusive midnight boundaries (e.g. `2026-04-15T00:00:00Z` to
 * `2026-04-16T00:00:00Z`) map to inclusive `['2026-04-15', '2026-04-15']`
 * regardless of local timezone offset, preventing both -1 day shift in negative
 * offsets and +1 day bleed into the next day.
 */
export function resolveInclusiveDateBounds(
  startsAt: string,
  endsAt: string,
  allDay: boolean,
): { startDay: Date; endDay: Date } | null {
  if (allDay) {
    const startKey = extractAllDayStartDateKey(startsAt);
    if (!startKey) return null;
    const startDay = parseDateKey(startKey);
    if (!startDay) return null;

    const trimmedEnd = endsAt.trim();
    const endMidnight = ISO_MIDNIGHT_DATE_RE.exec(trimmedEnd);
    let endDay: Date | null = null;

    if (endMidnight) {
      const parsedExclusiveEnd = parseDateKey(endMidnight[1]);
      if (parsedExclusiveEnd) {
        if (parsedExclusiveEnd.getTime() > startDay.getTime()) {
          endDay = addDaysLocal(parsedExclusiveEnd, -1);
        } else {
          endDay = startDay;
        }
      }
    } else {
      const prefix = ISO_DATE_PREFIX_RE.exec(trimmedEnd);
      if (
        prefix &&
        prefix[2] === '23' &&
        prefix[3] === '59'
      ) {
        endDay = parseDateKey(prefix[1]);
      }
      if (!endDay) {
        const endDate = new Date(trimmedEnd);
        if (!Number.isNaN(endDate.getTime())) {
          const isLocalMidnight =
            endDate.getHours() === 0 &&
            endDate.getMinutes() === 0 &&
            endDate.getSeconds() === 0 &&
            endDate.getMilliseconds() === 0;
          const adjusted =
            isLocalMidnight && endDate.getTime() > startDay.getTime()
              ? new Date(endDate.getTime() - 1)
              : endDate;
          endDay = new Date(
            adjusted.getFullYear(),
            adjusted.getMonth(),
            adjusted.getDate(),
          );
        }
      }
    }

    if (!endDay || endDay.getTime() < startDay.getTime()) {
      endDay = startDay;
    }
    return { startDay, endDay };
  }

  const startDate = new Date(startsAt);
  if (Number.isNaN(startDate.getTime())) return null;
  const startDay = new Date(
    startDate.getFullYear(),
    startDate.getMonth(),
    startDate.getDate(),
  );

  const endDate = new Date(endsAt);
  if (Number.isNaN(endDate.getTime()) || endDate.getTime() <= startDate.getTime()) {
    return { startDay, endDay: startDay };
  }

  const isLocalMidnight =
    endDate.getHours() === 0 &&
    endDate.getMinutes() === 0 &&
    endDate.getSeconds() === 0 &&
    endDate.getMilliseconds() === 0;
  const effectiveEnd = isLocalMidnight
    ? new Date(endDate.getTime() - 1)
    : endDate;
  const endDay = new Date(
    effectiveEnd.getFullYear(),
    effectiveEnd.getMonth(),
    effectiveEnd.getDate(),
  );

  return {
    startDay,
    endDay: endDay.getTime() < startDay.getTime() ? startDay : endDay,
  };
}

const MAX_MULTIDAY_EXPANSION_DAYS = 366;

export function getOccurrenceDateKeys(
  occ: Pick<CalendarEventOccurrence, 'starts_at' | 'ends_at' | 'all_day'>,
  clampRange?: { start: Date; end: Date },
): string[] {
  const bounds = resolveInclusiveDateBounds(
    occ.starts_at,
    occ.ends_at,
    occ.all_day,
  );
  if (!bounds) return [];

  let cursor = bounds.startDay;
  let last = bounds.endDay;

  if (clampRange) {
    const minDay = new Date(
      clampRange.start.getFullYear(),
      clampRange.start.getMonth(),
      clampRange.start.getDate(),
    );
    // clampRange.end is exclusive (e.g. start + 42 days)
    const maxExclusive = new Date(
      clampRange.end.getFullYear(),
      clampRange.end.getMonth(),
      clampRange.end.getDate(),
    );
    const maxDay = addDaysLocal(maxExclusive, -1);
    if (cursor.getTime() < minDay.getTime()) cursor = minDay;
    if (last.getTime() > maxDay.getTime()) last = maxDay;
    if (cursor.getTime() > last.getTime()) return [];
  }

  const keys: string[] = [];
  let steps = 0;
  while (
    cursor.getTime() <= last.getTime() &&
    steps < MAX_MULTIDAY_EXPANSION_DAYS
  ) {
    keys.push(toDateKey(cursor));
    cursor = addDaysLocal(cursor, 1);
    steps += 1;
  }
  return keys;
}

export function isMultiDayOccurrence(
  occ: Pick<CalendarEventOccurrence, 'starts_at' | 'ends_at' | 'all_day'>,
): boolean {
  const bounds = resolveInclusiveDateBounds(
    occ.starts_at,
    occ.ends_at,
    occ.all_day,
  );
  if (!bounds) return false;
  return bounds.endDay.getTime() > bounds.startDay.getTime();
}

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

  // Partition into overlap clusters so each cluster calculates its own totalColumns.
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
    const startPart = currentStartsAtLocal.slice(0, 10);
    const endPart = currentEndsAtLocal.slice(0, 10);
    const startDay = parseDateKey(startPart) ?? new Date();
    const endDay = parseDateKey(endPart) ?? startDay;
    const safeEnd =
      endDay.getTime() < startDay.getTime() ? startDay : endDay;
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
    const startsIso = `${toDateKey(startDay)}T00:00:00.000Z`;
    const endsIso = `${toDateKey(exclusiveEnd)}T00:00:00.000Z`;
    return { startsAt: startsIso, endsAt: endsIso };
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

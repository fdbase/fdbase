import type {
  CalendarEventOccurrence,
  CalendarEventStatus,
  CalendarEventTransparency,
} from '../../api/types';

export type CalendarViewMode = 'year' | 'month' | 'week' | 'day' | 'agenda';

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
  if (viewMode === 'year') {
    return `${anchorDate.getFullYear()}年`;
  }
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
 * calendar start/end dates without shifting UTC midnight -1 day in negative
 * UTC offsets or bleeding exclusive midnight end into the following day.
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
        endDay =
          parsedExclusiveEnd.getTime() > startDay.getTime()
            ? addDaysLocal(parsedExclusiveEnd, -1)
            : startDay;
      }
    } else {
      const prefix = ISO_DATE_PREFIX_RE.exec(trimmedEnd);
      if (prefix && prefix[2] === '23' && prefix[3] === '59') {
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
  if (
    Number.isNaN(endDate.getTime()) ||
    endDate.getTime() <= startDate.getTime()
  ) {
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

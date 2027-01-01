/**
 * Pure calendar domain helpers for FDBase NSH CalendarView.
 * Zero UI/side-effect dependencies so grid/week/agenda/RRULE/conflict math is 100% deterministic.
 */
import type {
  CalendarConflict,
  CalendarEventOccurrence,
  CalendarSummary,
} from "../../lib/types";

export type CalendarViewMode = "year" | "month" | "week" | "day";
export type RrulePreset = "none" | "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY" | "custom";

export interface CalendarDayCell {
  dateKey: string;
  dayNumber: number;
  inCurrentMonth: boolean;
  isToday: boolean;
  weekdayIndex: number;
}

export interface CalendarColorOption {
  id: string;
  hex: string;
  dotClass: string;
  pillBgClass: string;
  labelZh: string;
  labelEn: string;
}

export const CALENDAR_COLOR_OPTIONS: readonly CalendarColorOption[] = [
  {
    id: "cobalt",
    hex: "#0066DD",
    dotClass: "bg-cobalt",
    pillBgClass: "bg-cobalt/12",
    labelZh: "钴蓝",
    labelEn: "Cobalt",
  },
  {
    id: "added",
    hex: "#166B32",
    dotClass: "bg-added",
    pillBgClass: "bg-added/12",
    labelZh: "松绿",
    labelEn: "Sage",
  },
  {
    id: "warning",
    hex: "#E07B00",
    dotClass: "bg-warning",
    pillBgClass: "bg-warning/15",
    labelZh: "琥珀",
    labelEn: "Amber",
  },
  {
    id: "destructive",
    hex: "#C92A2A",
    dotClass: "bg-destructive",
    pillBgClass: "bg-destructive/12",
    labelZh: "朱红",
    labelEn: "Crimson",
  },
  {
    id: "ink",
    hex: "#171717",
    dotClass: "bg-foreground",
    pillBgClass: "bg-tint-strong",
    labelZh: "墨黑",
    labelEn: "Ink",
  },
] as const;

export function resolveCalendarDotClass(color?: string | null): string {
  const norm = (color ?? "").trim().toLowerCase();
  if (!norm) return "bg-cobalt";
  if (norm === "added" || norm.includes("166b") || norm.includes("46bf") || norm.includes("10b9") || norm.includes("22c5")) {
    return "bg-added";
  }
  if (norm === "warning" || norm.includes("e07b") || norm.includes("ff8a") || norm.includes("f59e") || norm.includes("d977")) {
    return "bg-warning";
  }
  if (norm === "destructive" || norm.includes("c92a") || norm.includes("ef44") || norm.includes("ff5c")) {
    return "bg-destructive";
  }
  if (norm === "ink" || norm === "#171717" || norm === "#000000") {
    return "bg-foreground";
  }
  return "bg-cobalt";
}

export function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** Formats a Date as local YYYY-MM-DD. */
export function formatLocalDateKey(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** Parses YYYY-MM-DD into a local midnight Date. */
export function parseLocalDateKey(dateKey: string): Date {
  const parts = dateKey.split("-").map((p) => Number(p));
  if (parts.length === 3 && parts.every((n) => Number.isFinite(n))) {
    return new Date(parts[0], parts[1] - 1, parts[2], 0, 0, 0, 0);
  }
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
}

export function addDays(date: Date, delta: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + delta, 0, 0, 0, 0);
}

export function addMonths(date: Date, delta: number): Date {
  return new Date(date.getFullYear(), date.getMonth() + delta, 1, 0, 0, 0, 0);
}

export function startOfWeekMonday(date: Date): Date {
  const day = date.getDay(); // 0=Sun..6=Sat
  const offset = day === 0 ? -6 : 1 - day;
  return addDays(date, offset);
}

/** Builds a 42-cell (6x7, Monday-first) month grid around `anchorDate`. */
export function buildMonthGridCells(anchorDate: Date, today: Date = new Date()): CalendarDayCell[] {
  const year = anchorDate.getFullYear();
  const month = anchorDate.getMonth();
  const firstOfMonth = new Date(year, month, 1, 0, 0, 0, 0);
  const gridStart = startOfWeekMonday(firstOfMonth);
  const todayKey = formatLocalDateKey(today);
  const cells: CalendarDayCell[] = [];
  for (let i = 0; i < 42; i += 1) {
    const d = addDays(gridStart, i);
    const key = formatLocalDateKey(d);
    cells.push({
      dateKey: key,
      dayNumber: d.getDate(),
      inCurrentMonth: d.getMonth() === month && d.getFullYear() === year,
      isToday: key === todayKey,
      weekdayIndex: i % 7,
    });
  }
  return cells;
}

/** Builds a 7-day Monday-Sunday week array around `anchorDate`. */
export function buildWeekDays(anchorDate: Date, today: Date = new Date()): CalendarDayCell[] {
  const start = startOfWeekMonday(anchorDate);
  const todayKey = formatLocalDateKey(today);
  const days: CalendarDayCell[] = [];
  for (let i = 0; i < 7; i += 1) {
    const d = addDays(start, i);
    const key = formatLocalDateKey(d);
    days.push({
      dateKey: key,
      dayNumber: d.getDate(),
      inCurrentMonth: true,
      isToday: key === todayKey,
      weekdayIndex: i,
    });
  }
  return days;
}

/** Computes RFC 3339 UTC query bounds `[start, end]` covering the active view window. */
export function getRangeForView(anchorDate: Date, mode: CalendarViewMode): {
  start: string;
  end: string;
} {
  if (mode === "year") {
    const start = new Date(anchorDate.getFullYear(), 0, 1, 0, 0, 0, 0);
    const end = new Date(anchorDate.getFullYear() + 1, 0, 1, 0, 0, 0, 0);
    return { start: start.toISOString(), end: end.toISOString() };
  }
  if (mode === "month") {
    const first = new Date(anchorDate.getFullYear(), anchorDate.getMonth(), 1, 0, 0, 0, 0);
    const gridStart = startOfWeekMonday(first);
    const gridEnd = addDays(gridStart, 42);
    return { start: gridStart.toISOString(), end: gridEnd.toISOString() };
  }
  if (mode === "week") {
    const weekStart = startOfWeekMonday(anchorDate);
    const weekEnd = addDays(weekStart, 7);
    return { start: weekStart.toISOString(), end: weekEnd.toISOString() };
  }
  // Day view: full local day [00:00, next 00:00)
  const start = new Date(
    anchorDate.getFullYear(),
    anchorDate.getMonth(),
    anchorDate.getDate(),
    0,
    0,
    0,
    0,
  );
  const end = addDays(start, 1);
  return { start: start.toISOString(), end: end.toISOString() };
}

/** Per-occurrence conflict key (`${event_id}::${starts_at}`). */
export function occurrenceConflictKey(eventId: string, startsAt: string): string {
  return `${eventId}::${startsAt}`;
}

export function buildConflictKeySet(conflicts: readonly CalendarConflict[]): Set<string> {
  const keys = new Set<string>();
  for (const c of conflicts) {
    keys.add(occurrenceConflictKey(c.event_a.event_id, c.event_a.starts_at));
    keys.add(occurrenceConflictKey(c.event_b.event_id, c.event_b.starts_at));
  }
  return keys;
}

/**
 * Checks whether an occurrence touches a local `YYYY-MM-DD` date cell.
 * Handles all-day events cleanly so an exclusive next-day midnight `ends_at`
 * never bleeds into the following day.
 */
export function occurrenceTouchesDate(occ: CalendarEventOccurrence, dateKey: string): boolean {
  const startMs = Date.parse(occ.starts_at);
  const rawEndMs = Date.parse(occ.ends_at);
  if (!Number.isFinite(startMs)) return false;

  if (occ.all_day) {
    const startKey = occ.starts_at.slice(0, 10);
    if (!Number.isFinite(rawEndMs) || rawEndMs <= startMs) {
      return dateKey === startKey;
    }
    const inclusiveEnd = new Date(rawEndMs - 1);
    const endKey = inclusiveEnd.toISOString().slice(0, 10);
    return dateKey >= startKey && dateKey <= endKey;
  }

  const dayStart = parseLocalDateKey(dateKey).getTime();
  const dayEnd = addDays(parseLocalDateKey(dateKey), 1).getTime();
  const endMs = Number.isFinite(rawEndMs) && rawEndMs > startMs ? rawEndMs : startMs + 60_000;
  return startMs < dayEnd && endMs > dayStart;
}

export function formatTimeHm(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "--:--";
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatOccurrenceTimeRange(occ: CalendarEventOccurrence, allDayLabel: string): string {
  if (occ.all_day) return allDayLabel;
  return `${formatTimeHm(occ.starts_at)} - ${formatTimeHm(occ.ends_at)}`;
}

export function formatDateTimeBadge(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatSlotWindow(startsAt: string, endsAt: string): string {
  const s = new Date(startsAt);
  const e = new Date(endsAt);
  if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime())) {
    return `${startsAt} - ${endsAt}`;
  }
  const sameDay = formatLocalDateKey(s) === formatLocalDateKey(e);
  if (sameDay) {
    return `${formatLocalDateKey(s)}  ${pad2(s.getHours())}:${pad2(s.getMinutes())} – ${pad2(e.getHours())}:${pad2(e.getMinutes())}`;
  }
  return `${formatDateTimeBadge(startsAt)} – ${formatDateTimeBadge(endsAt)}`;
}

export function formatPeriodHeading(anchorDate: Date, mode: CalendarViewMode, isZh: boolean): string {
  const year = anchorDate.getFullYear();
  const month = anchorDate.getMonth() + 1;
  const day = anchorDate.getDate();
  if (mode === "year") {
    return isZh ? `${year}年` : String(year);
  }
  if (mode === "month") {
    return isZh
      ? `${year}年${month}月`
      : `${EN_MONTH_NAMES[anchorDate.getMonth()]} ${year}`;
  }
  if (mode === "week") {
    const start = startOfWeekMonday(anchorDate);
    const end = addDays(start, 6);
    const startStr = `${start.getMonth() + 1}/${start.getDate()}`;
    const endStr = `${end.getMonth() + 1}/${end.getDate()}`;
    return isZh ? `${year}年 · ${startStr} – ${endStr}` : `${startStr} – ${endStr}, ${year}`;
  }
  const dowIdx = anchorDate.getDay() === 0 ? 6 : anchorDate.getDay() - 1;
  const dow = isZh ? WEEKDAY_LABELS_ZH[dowIdx] : WEEKDAY_LABELS_EN[dowIdx];
  return isZh ? `${year}年${month}月${day}日 ${dow}` : `${dow}, ${EN_MONTH_NAMES[anchorDate.getMonth()]} ${day}`;
}

const EN_MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

export const WEEKDAY_LABELS_ZH = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"] as const;
export const WEEKDAY_LABELS_EN = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;

export function isoToLocalDateInput(iso: string, allDay?: boolean): string {
  if (allDay && iso.length >= 10) return iso.slice(0, 10);
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return formatLocalDateKey(new Date());
  return formatLocalDateKey(d);
}

export function isoToLocalTimeInput(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "09:00";
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** Combines `YYYY-MM-DD` and `HH:mm` into an RFC 3339 ISO string. */
export function combineDateTimeToIso(
  dateStr: string,
  timeStr: string,
  allDay: boolean,
  isEnd: boolean,
): string | null {
  const trimmedDate = dateStr.trim();
  const dateParts = trimmedDate.split("-").map((p) => Number(p));
  if (dateParts.length !== 3 || dateParts.some((n) => !Number.isFinite(n))) {
    return null;
  }
  const [y, m, d] = dateParts;
  if (allDay) {
    const dt = new Date(Date.UTC(y, m - 1, isEnd ? d + 1 : d, 0, 0, 0, 0));
    if (Number.isNaN(dt.getTime())) return null;
    return dt.toISOString();
  }
  const timeParts = timeStr.trim().split(":").map((p) => Number(p));
  const hh = Number.isFinite(timeParts[0]) ? timeParts[0] : 9;
  const mm = Number.isFinite(timeParts[1]) ? timeParts[1] : 0;
  const dt = new Date(y, m - 1, d, hh, mm, 0, 0);
  if (Number.isNaN(dt.getTime())) return null;
  return dt.toISOString();
}

export function detectRrulePreset(rrule?: string | null): RrulePreset {
  const raw = (rrule ?? "").trim().toUpperCase();
  if (!raw) return "none";
  if (raw === "FREQ=DAILY") return "DAILY";
  if (raw === "FREQ=WEEKLY") return "WEEKLY";
  if (raw === "FREQ=MONTHLY") return "MONTHLY";
  if (raw === "FREQ=YEARLY") return "YEARLY";
  return "custom";
}

export function presetToRrule(preset: RrulePreset, customRule: string): string | null {
  if (preset === "none") return null;
  if (preset === "custom") {
    const trimmed = customRule.trim();
    return trimmed ? trimmed : null;
  }
  return `FREQ=${preset}`;
}

export function parseCommaSeparatedList(raw: string): string[] {
  return raw
    .split(/[,，\n]/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function groupOccurrencesByDate(
  occurrences: readonly CalendarEventOccurrence[],
): Array<{ dateKey: string; items: CalendarEventOccurrence[] }> {
  const sorted = [...occurrences].sort((a, b) => a.starts_at.localeCompare(b.starts_at));
  const map = new Map<string, CalendarEventOccurrence[]>();
  for (const occ of sorted) {
    const key = occ.all_day ? occ.starts_at.slice(0, 10) : isoToLocalDateInput(occ.starts_at, false);
    const list = map.get(key) ?? [];
    list.push(occ);
    map.set(key, list);
  }
  return Array.from(map.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([dateKey, items]) => ({ dateKey, items }));
}

export function resolveDefaultTimezone(calendars: readonly CalendarSummary[]): string {
  const def = calendars.find((c) => c.is_default) ?? calendars[0];
  if (def?.timezone) return def.timezone;
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

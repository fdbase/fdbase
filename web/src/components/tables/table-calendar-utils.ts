/**
 * Pure data/field resolution, record projection, agenda grouping, and keyboard
 * navigation helpers for `TablesCalendarView`.
 *
 * Kept strictly free of `@/` path aliases so `node --test` can import it directly.
 */

import {
  addDays,
  addMonths,
  buildMonthGrid,
  compareDateKeys,
  formatShortTime,
  makeDateKey,
  parseDateKey,
  parseFlexibleDateInput,
  type DateKey,
  type SpanningCalendarItem,
  type WeekStartDay,
} from "../../lib/calendar-grid.ts";
import {
  getRecordFieldValue,
  getRowAnomalyLevel,
  type AnomalyLevel,
  type CalendarViewConfig,
  type ServerQueryFilterItem,
} from "../../lib/tables-ux.ts";
import type { TableField, TableRecord } from "../../types.ts";
import {
  formatCellValue,
  getSelectToneStyle,
  isDateField,
  isFormulaField,
  isSingleSelectField,
  resolveSelectChoice,
  type SelectToneStyle,
} from "./table-format.ts";

export interface ResolvedCalendarFields {
  dateFields: TableField[];
  dateField: TableField | null;
  endDateField: TableField | null;
  titleField: TableField | null;
  colorField: TableField | null;
  secondaryFields: TableField[];
}

export interface TableCalendarEntry {
  record: TableRecord;
  title: string;
  startKey: DateKey;
  endKey: DateKey;
  hasTime: boolean;
  startTimeLabel?: string;
  tone: SelectToneStyle;
  colorLabel?: string;
  anomalyLevel: AnomalyLevel;
  isMultiDay: boolean;
}

export interface AgendaDayGroup {
  dateKey: DateKey;
  entries: TableCalendarEntry[];
}

export interface CalendarVisibleRange {
  fieldKey: string;
  /** Inclusive lower bound pushed to server `gte` filter */
  rangeStart: string;
  /** Inclusive upper bound pushed to server `lte` filter */
  rangeEnd: string;
  /** First visible cell date in the 6-week grid */
  visibleStart: DateKey;
  /** Last visible cell date in the 6-week grid */
  visibleEnd: DateKey;
}

export type CalendarKeyboardAction =
  | { type: "focus"; dateKey: DateKey; year: number; month: number }
  | { type: "today" }
  | { type: "subview"; mode: "month" | "agenda" }
  | { type: "none" };

const END_DATE_NAME_HINT = /(?:end|due|until|finish|deadline|to_date|结束|截止|到期)/i;

/**
 * Resolves the active calendar projection fields from explicit `CalendarViewConfig`
 * or sensible auto-detection defaults.
 */
export function resolveCalendarFields(
  fields: ReadonlyArray<TableField>,
  config: CalendarViewConfig = {},
): ResolvedCalendarFields {
  const dateFields = fields.filter((f) => isDateField(f));

  let dateField: TableField | null = null;
  if (config.date_field) {
    dateField = dateFields.find((f) => f.field_key === config.date_field) ?? null;
  }
  if (!dateField) {
    dateField = dateFields[0] ?? null;
  }

  let endDateField: TableField | null = null;
  if (config.end_date_field === "__none__") {
    endDateField = null;
  } else if (config.end_date_field) {
    endDateField =
      dateFields.find(
        (f) => f.field_key === config.end_date_field && f.field_key !== dateField?.field_key,
      ) ?? null;
  } else if (dateField && dateFields.length > 1) {
    endDateField =
      dateFields.find(
        (f) =>
          f.field_key !== dateField.field_key &&
          (END_DATE_NAME_HINT.test(f.field_key) || END_DATE_NAME_HINT.test(f.name)),
      ) ?? null;
  }

  let titleField: TableField | null = null;
  if (config.title_field) {
    titleField = fields.find((f) => f.field_key === config.title_field) ?? null;
  }
  if (!titleField) {
    titleField =
      fields.find(
        (f) =>
          f.field_key !== dateField?.field_key &&
          f.field_key !== endDateField?.field_key &&
          !isFormulaField(f) &&
          f.type !== "auto_number" &&
          f.type !== "checkbox",
      ) ??
      fields.find((f) => f.field_key !== dateField?.field_key) ??
      fields[0] ??
      null;
  }

  let colorField: TableField | null = null;
  if (config.color_field === "__none__") {
    colorField = null;
  } else if (config.color_field) {
    colorField =
      fields.find((f) => f.field_key === config.color_field && isSingleSelectField(f)) ?? null;
  } else {
    colorField = fields.find((f) => isSingleSelectField(f)) ?? null;
  }

  const excludedKeys = new Set(
    [
      dateField?.field_key,
      endDateField?.field_key,
      titleField?.field_key,
      colorField?.field_key,
    ].filter((k): k is string => Boolean(k)),
  );
  const secondaryFields = fields.filter((f) => !excludedKeys.has(f.field_key)).slice(0, 2);

  return {
    dateFields,
    dateField,
    endDateField,
    titleField,
    colorField,
    secondaryFields,
  };
}

/**
 * Checks whether a date field can be prefilled when creating a record on a calendar day.
 */
export function isDateFieldWritable(field: TableField | null): boolean {
  return Boolean(field && !isFormulaField(field) && field.type !== "auto_number");
}

/**
 * Checks whether a date field expects a datetime timestamp rather than a date-only `YYYY-MM-DD`.
 */
export function isDateTimeTableField(field: TableField | null): boolean {
  if (!field) return false;
  return field.type === "datetime" || field.options?.include_time === true;
}

/**
 * Replaces ONLY the civil date (`YYYY-MM-DD`) portion of a stored date/datetime value
 * while preserving the original `HH:mm:ss` and timezone suffix when present.
 */
export function replaceDateKeyPreservingTime(
  rawValue: unknown,
  targetDateKey: DateKey,
  includeTime: boolean,
): string {
  if (typeof rawValue === "string") {
    const trimmed = rawValue.trim();
    const m =
      /^(\d{4}-\d{2}-\d{2})([T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)$/.exec(
        trimmed,
      );
    if (m?.[2]) {
      return `${targetDateKey}${m[2]}`;
    }
  }
  return includeTime ? `${targetDateKey}T09:00:00` : targetDateKey;
}

/**
 * Projects table records into spanning calendar items (dated) + undated records.
 */
export function projectRecordsToCalendar(
  records: ReadonlyArray<TableRecord>,
  fields: ReadonlyArray<TableField>,
  resolved: ResolvedCalendarFields,
  locale: string,
): {
  spanningItems: SpanningCalendarItem<TableCalendarEntry>[];
  entries: TableCalendarEntry[];
  undatedRecords: TableRecord[];
} {
  if (!resolved.dateField) {
    return { spanningItems: [], entries: [], undatedRecords: [...records] };
  }

  const defaultTone = getSelectToneStyle("blue");
  const entries: TableCalendarEntry[] = [];
  const spanningItems: SpanningCalendarItem<TableCalendarEntry>[] = [];
  const undatedRecords: TableRecord[] = [];

  for (const record of records) {
    const rawStart = getRecordFieldValue(record, resolved.dateField);
    const parsedStart = parseFlexibleDateInput(rawStart);
    if (!parsedStart) {
      undatedRecords.push(record);
      continue;
    }

    let endKey = parsedStart.dateKey;
    if (resolved.endDateField) {
      const rawEnd = getRecordFieldValue(record, resolved.endDateField);
      const parsedEnd = parseFlexibleDateInput(rawEnd);
      if (parsedEnd && compareDateKeys(parsedEnd.dateKey, parsedStart.dateKey) >= 0) {
        endKey = parsedEnd.dateKey;
      }
    }

    let title = "";
    if (resolved.titleField) {
      const rawTitle = getRecordFieldValue(record, resolved.titleField);
      if (rawTitle !== null && rawTitle !== undefined && String(rawTitle).trim() !== "") {
        title = formatCellValue(resolved.titleField, rawTitle, record, locale);
      }
    }
    if (!title || title === "—") {
      title = `#${record.auto_number}`;
    }

    let tone = defaultTone;
    let colorLabel: string | undefined;
    if (resolved.colorField) {
      const rawColor = getRecordFieldValue(record, resolved.colorField);
      const choice = resolveSelectChoice(resolved.colorField, rawColor, locale);
      if (choice) {
        tone = getSelectToneStyle(choice.color, choice.value);
        colorLabel = choice.displayLabel;
      }
    }

    const anomalyLevel = getRowAnomalyLevel(record, fields);
    const startTimeLabel =
      parsedStart.hasTime && typeof parsedStart.startMinutes === "number"
        ? formatShortTime(parsedStart.startMinutes, locale)
        : undefined;

    const entry: TableCalendarEntry = {
      record,
      title,
      startKey: parsedStart.dateKey,
      endKey,
      hasTime: parsedStart.hasTime,
      startTimeLabel,
      tone,
      colorLabel,
      anomalyLevel,
      isMultiDay: compareDateKeys(endKey, parsedStart.dateKey) > 0,
    };

    entries.push(entry);
    spanningItems.push({
      id: record.id,
      startKey: entry.startKey,
      endKey: entry.endKey,
      title: entry.title,
      data: entry,
    });
  }

  return { spanningItems, entries, undatedRecords };
}

/**
 * Groups calendar entries overlapping the given month into chronological agenda buckets.
 */
export function buildMonthlyAgendaGroups(
  entries: ReadonlyArray<TableCalendarEntry>,
  year: number,
  monthIndex: number,
): AgendaDayGroup[] {
  const monthStart = makeDateKey(year, monthIndex, 1);
  // Day 0 of next month is the last day of `monthIndex`.
  const lastDayOfMonth = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
  const monthEnd = makeDateKey(year, monthIndex, lastDayOfMonth);

  const map = new Map<DateKey, TableCalendarEntry[]>();
  for (const entry of entries) {
    if (
      compareDateKeys(entry.endKey, monthStart) < 0 ||
      compareDateKeys(entry.startKey, monthEnd) > 0
    ) {
      continue;
    }
    // Anchor in agenda on the entry's start day if within the month, otherwise on the 1st of the month.
    const bucketKey = compareDateKeys(entry.startKey, monthStart) < 0 ? monthStart : entry.startKey;
    const list = map.get(bucketKey);
    if (list) list.push(entry);
    else map.set(bucketKey, [entry]);
  }

  return Array.from(map.entries())
    .sort(([a], [b]) => compareDateKeys(a, b))
    .map(([dateKey, dayEntries]) => ({
      dateKey,
      entries: [...dayEntries].sort((a, b) => {
        if (a.hasTime !== b.hasTime) return a.hasTime ? 1 : -1;
        if (a.startTimeLabel && b.startTimeLabel && a.startTimeLabel !== b.startTimeLabel) {
          return a.startTimeLabel.localeCompare(b.startTimeLabel);
        }
        return a.record.auto_number - b.record.auto_number;
      }),
    }));
}

/**
 * Resolves WAI-ARIA APG calendar grid keyboard shortcuts into a pure navigation action.
 */
export function resolveCalendarGridKeyboardAction(
  key: string,
  focusedDateKey: DateKey,
  weekStartsOn: WeekStartDay = 1,
): CalendarKeyboardAction {
  const parsed = parseDateKey(focusedDateKey);
  if (!parsed) return { type: "none" };

  const moveByDays = (delta: number): CalendarKeyboardAction => {
    const nextKey = addDays(focusedDateKey, delta);
    const nextParsed = parseDateKey(nextKey)!;
    return {
      type: "focus",
      dateKey: nextKey,
      year: nextParsed.year,
      month: nextParsed.month,
    };
  };

  if (key === "ArrowLeft") return moveByDays(-1);
  if (key === "ArrowRight") return moveByDays(1);
  if (key === "ArrowUp") return moveByDays(-7);
  if (key === "ArrowDown") return moveByDays(7);

  if (key === "Home" || key === "End") {
    const utc = new Date(Date.UTC(parsed.year, parsed.month, parsed.day));
    const offsetInWeek = (utc.getUTCDay() - weekStartsOn + 7) % 7;
    return moveByDays(key === "Home" ? -offsetInWeek : 6 - offsetInWeek);
  }

  if (key === "PageUp" || key === "PageDown") {
    const targetMonth = addMonths(parsed.year, parsed.month, key === "PageUp" ? -1 : 1);
    const maxDay = new Date(Date.UTC(targetMonth.year, targetMonth.month + 1, 0)).getUTCDate();
    const clampedDay = Math.min(parsed.day, maxDay);
    const nextKey = makeDateKey(targetMonth.year, targetMonth.month, clampedDay);
    return {
      type: "focus",
      dateKey: nextKey,
      year: targetMonth.year,
      month: targetMonth.month,
    };
  }

  if (key === "t" || key === "T") return { type: "today" };
  if (key === "m" || key === "M") return { type: "subview", mode: "month" };
  if (key === "a" || key === "A") return { type: "subview", mode: "agenda" };

  return { type: "none" };
}

/**
 * Computes the server pushdown date bounds `[rangeStart, rangeEnd]` for the visible
 * 6-week calendar window so changing months queries the server instead of truncating
 * against the newest 500 records.
 */
export function computeCalendarVisibleRange(
  year: number,
  monthIndex: number,
  weekStartsOn: WeekStartDay,
  dateField: TableField | null,
): CalendarVisibleRange | null {
  if (!dateField || !dateField.field_key) return null;
  const weeks = buildMonthGrid(year, monthIndex, { weekStartsOn });
  const visibleStart = weeks[0]?.startKey;
  const visibleEnd = weeks[weeks.length - 1]?.endKey;
  if (!visibleStart || !visibleEnd) return null;

  // DateTime fields stored in UTC may shift +/-1 calendar day across local timezones,
  // and string comparison against ISO timestamps needs the end-of-day suffix so
  // `2026-05-10T08:30:00Z <= 2026-05-10T23:59:59.999Z` matches reliably.
  if (isDateTimeTableField(dateField)) {
    return {
      fieldKey: dateField.field_key,
      rangeStart: addDays(visibleStart, -1),
      rangeEnd: `${addDays(visibleEnd, 1)}T23:59:59.999Z`,
      visibleStart,
      visibleEnd,
    };
  }

  return {
    fieldKey: dateField.field_key,
    rangeStart: visibleStart,
    rangeEnd: `${visibleEnd}T23:59:59.999Z`,
    visibleStart,
    visibleEnd,
  };
}

/**
 * Merges calendar visible-range `gte` / `lte` filters with user-configured view filters.
 * When the user has active `OR` filters, preserves their `OR` clause untouched rather than
 * mixing `gte`/`lte` into a flat `OR` group (which would invert the range restriction).
 */
export function mergeCalendarRangeFilters(
  userFilters: ReadonlyArray<ServerQueryFilterItem>,
  conjunction: "and" | "or",
  range: CalendarVisibleRange | null,
): { filters: ServerQueryFilterItem[]; conjunction: "and" | "or" } {
  if (!range) {
    return { filters: [...userFilters], conjunction };
  }
  const rangeFilters: ServerQueryFilterItem[] = [
    { field: range.fieldKey, op: "gte", value: range.rangeStart },
    { field: range.fieldKey, op: "lte", value: range.rangeEnd },
  ];
  if (userFilters.length === 0) {
    return { filters: rangeFilters, conjunction: "and" };
  }
  if (conjunction === "or") {
    return { filters: [...userFilters], conjunction: "or" };
  }
  return {
    filters: [...userFilters, ...rangeFilters],
    conjunction: "and",
  };
}

function matchesSingleServerFilter(record: TableRecord, filter: ServerQueryFilterItem): boolean {
  const raw = record.data?.[filter.field];
  const empty =
    raw === null || raw === undefined || raw === "" || (Array.isArray(raw) && raw.length === 0);
  const op = filter.op;
  if (op === "is_empty") return empty;
  if (op === "is_not_empty" || op === "not_empty") return !empty;
  if (empty) return op === "neq" || op === "not_contains" || op === "not_in";

  const rawStr = Array.isArray(raw) ? raw.join(", ") : String(raw);
  const targetStr = filter.value === null || filter.value === undefined ? "" : String(filter.value);

  switch (op) {
    case "eq":
      return rawStr.toLowerCase() === targetStr.toLowerCase();
    case "neq":
      return rawStr.toLowerCase() !== targetStr.toLowerCase();
    case "contains":
      return rawStr.toLowerCase().includes(targetStr.toLowerCase());
    case "not_contains":
      return !rawStr.toLowerCase().includes(targetStr.toLowerCase());
    case "starts_with":
      return rawStr.toLowerCase().startsWith(targetStr.toLowerCase());
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      const aNum = Number(raw);
      const bNum = Number(filter.value);
      const cmp =
        Number.isFinite(aNum) && Number.isFinite(bNum)
          ? aNum - bNum
          : rawStr.localeCompare(targetStr);
      if (op === "gt") return cmp > 0;
      if (op === "gte") return cmp >= 0;
      if (op === "lt") return cmp < 0;
      return cmp <= 0;
    }
    case "in":
    case "not_in": {
      const list = Array.isArray(filter.value)
        ? filter.value.map((v) => String(v).toLowerCase())
        : targetStr
            .split(",")
            .map((v) => v.trim().toLowerCase())
            .filter(Boolean);
      const hit = Array.isArray(raw)
        ? raw.some((v) => list.includes(String(v).toLowerCase()))
        : list.includes(rawStr.toLowerCase());
      return op === "in" ? hit : !hit;
    }
    default:
      return true;
  }
}

/**
 * Evaluates a set of `OR` filters on records client-side so Calendar view can keep pushing
 * its visible month `gte`/`lte` bounds to the server via `AND` without corrupting `OR` logic.
 */
export function filterRecordsByOrPredicates(
  records: ReadonlyArray<TableRecord>,
  orFilters: ReadonlyArray<ServerQueryFilterItem>,
): TableRecord[] {
  if (orFilters.length === 0) return records as TableRecord[];
  return records.filter((rec) => orFilters.some((f) => matchesSingleServerFilter(rec, f)));
}

/**
 * Resolves the effective server query filter payload for calendar mode (or returns user filters unchanged).
 * When Calendar mode has `OR` user filters, pushes the month range `[gte, lte]` to the server with `AND`
 * and returns `clientOrFilters` so the month window is strictly preserved while evaluating `OR` accurately.
 */
export function buildEffectiveQueryFiltersForView(params: {
  viewMode: string;
  fields: ReadonlyArray<TableField>;
  calendarConfig: CalendarViewConfig;
  calendarYear: number;
  calendarMonth: number;
  locale: string;
  userFilters: ReadonlyArray<ServerQueryFilterItem>;
  conjunction: "and" | "or";
}): {
  filters: ServerQueryFilterItem[];
  conjunction: "and" | "or";
  clientOrFilters: ServerQueryFilterItem[];
} {
  if (params.viewMode !== "calendar") {
    return {
      filters: [...params.userFilters],
      conjunction: params.conjunction,
      clientOrFilters: [],
    };
  }
  const weekStartsOn: WeekStartDay =
    params.calendarConfig.week_starts_on ?? (params.locale.startsWith("zh") ? 1 : 0);
  const { dateField } = resolveCalendarFields(params.fields, params.calendarConfig);
  const range = computeCalendarVisibleRange(
    params.calendarYear,
    params.calendarMonth,
    weekStartsOn,
    dateField,
  );
  if (range && params.conjunction === "or" && params.userFilters.length > 0) {
    return {
      filters: [
        { field: range.fieldKey, op: "gte", value: range.rangeStart },
        { field: range.fieldKey, op: "lte", value: range.rangeEnd },
      ],
      conjunction: "and",
      clientOrFilters: [...params.userFilters],
    };
  }
  const merged = mergeCalendarRangeFilters(params.userFilters, params.conjunction, range);
  return { ...merged, clientOrFilters: [] };
}

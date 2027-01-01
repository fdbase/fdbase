/**
 * tableGanttHelpers.ts — Pure Gantt timeline calculation helpers:
 * - Resolves record spans from `date_range` or `(start_date_field, end_date_field)`
 * - Computes day/week/month zoom ticks, pixel bar offsets, widths, and milestone flags
 * - Pure ISO date shifting for quick bar date adjustment
 */
import type { TableField, TableRecord } from "../../lib/types";
import { parseDateRangeValue } from "./tableCellCodecs";
import { type ExtendedFieldMeta, resolveExtendedFieldKind } from "./tableFieldTypes";

export type GanttZoom = "day" | "week" | "month";

export interface GanttRecordSpan {
  startIso: string;
  endIso: string;
  startMs: number;
  endMs: number;
  isMilestone: boolean;
}

export interface GanttTimelineTick {
  key: string;
  label: string;
  leftPx: number;
  widthPx: number;
  isToday: boolean;
}

export interface GanttBarLayout {
  record: TableRecord;
  span: GanttRecordSpan | null;
  leftPx: number;
  widthPx: number;
  isMilestone: boolean;
}

export interface GanttTimelineLayout {
  zoom: GanttZoom;
  rangeStartMs: number;
  rangeEndMs: number;
  totalWidthPx: number;
  dayWidthPx: number;
  todayOffsetPx: number | null;
  ticks: GanttTimelineTick[];
  bars: GanttBarLayout[];
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function parseIsoDateToUtcMs(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().slice(0, 10);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1;
  const d = Number(m[3]);
  const ms = Date.UTC(y, mo, d);
  const check = new Date(ms);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo || check.getUTCDate() !== d) {
    return null;
  }
  return ms;
}

export function utcMsToIsoDate(ms: number): string {
  const dt = new Date(ms);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function shiftIsoDateDays(iso: string, deltaDays: number): string {
  const ms = parseIsoDateToUtcMs(iso);
  if (ms === null) return iso;
  return utcMsToIsoDate(ms + deltaDays * MS_PER_DAY);
}

export function dayWidthForZoom(zoom: GanttZoom): number {
  if (zoom === "day") return 34;
  if (zoom === "week") return 16;
  return 6;
}

/** Resolves start/end dates from a `date_range` field OR `(startFieldKey, endFieldKey)`. */
export function extractRecordGanttSpan(
  record: TableRecord,
  fields: readonly TableField[],
  startFieldKey: string | null,
  endFieldKey: string | null,
  fieldMetaByKey?: Readonly<Record<string, ExtendedFieldMeta>>,
): GanttRecordSpan | null {
  const startField = startFieldKey ? fields.find((f) => f.key === startFieldKey) : null;
  if (!startField) return null;
  const startKind = resolveExtendedFieldKind(startField, fieldMetaByKey?.[startField.key]);

  let startIso = "";
  let endIso = "";

  if (startKind === "date_range") {
    const parsed = parseDateRangeValue(record.cells[startField.key]);
    startIso = parsed.start.slice(0, 10);
    endIso = (parsed.end || parsed.start).slice(0, 10);
  } else {
    const rawStart = record.cells[startField.key];
    startIso = typeof rawStart === "string" ? rawStart.trim().slice(0, 10) : "";
    const endField = endFieldKey ? fields.find((f) => f.key === endFieldKey) : null;
    if (endField) {
      const rawEnd = record.cells[endField.key];
      endIso = typeof rawEnd === "string" ? rawEnd.trim().slice(0, 10) : "";
    }
    if (!endIso && startIso) endIso = startIso;
    if (!startIso && endIso) startIso = endIso;
  }

  const startMs = parseIsoDateToUtcMs(startIso);
  const endMsRaw = parseIsoDateToUtcMs(endIso);
  if (startMs === null) return null;
  const endMs = endMsRaw !== null && endMsRaw >= startMs ? endMsRaw : startMs;
  return {
    startIso: utcMsToIsoDate(startMs),
    endIso: utcMsToIsoDate(endMs),
    startMs,
    endMs,
    isMilestone: startMs === endMs,
  };
}

export function computeGanttTimelineLayout(
  records: readonly TableRecord[],
  fields: readonly TableField[],
  opts: {
    startFieldKey: string | null;
    endFieldKey: string | null;
    zoom: GanttZoom;
    fieldMetaByKey?: Readonly<Record<string, ExtendedFieldMeta>>;
    todayIso?: string;
  },
): GanttTimelineLayout {
  const dayWidthPx = dayWidthForZoom(opts.zoom);
  const todayIso = opts.todayIso ?? new Date().toISOString().slice(0, 10);
  const todayMs = parseIsoDateToUtcMs(todayIso) ?? Date.UTC(2026, 0, 1);

  const spans = records.map((rec) =>
    extractRecordGanttSpan(rec, fields, opts.startFieldKey, opts.endFieldKey, opts.fieldMetaByKey),
  );

  let minMs = Number.POSITIVE_INFINITY;
  let maxMs = Number.NEGATIVE_INFINITY;
  for (const s of spans) {
    if (!s) continue;
    if (s.startMs < minMs) minMs = s.startMs;
    if (s.endMs > maxMs) maxMs = s.endMs;
  }
  if (!Number.isFinite(minMs) || !Number.isFinite(maxMs)) {
    minMs = todayMs - 7 * MS_PER_DAY;
    maxMs = todayMs + 21 * MS_PER_DAY;
  }

  const padBefore = opts.zoom === "month" ? 10 : 3;
  const padAfter = opts.zoom === "month" ? 20 : 10;
  const rangeStartMs = minMs - padBefore * MS_PER_DAY;
  const minSpanDays = opts.zoom === "day" ? 21 : opts.zoom === "week" ? 42 : 90;
  const rangeEndMs = Math.max(
    maxMs + padAfter * MS_PER_DAY,
    rangeStartMs + minSpanDays * MS_PER_DAY,
  );
  const totalDays = Math.max(1, Math.round((rangeEndMs - rangeStartMs) / MS_PER_DAY) + 1);
  const totalWidthPx = Math.round(totalDays * dayWidthPx);

  const ticks: GanttTimelineTick[] = [];
  if (opts.zoom === "day") {
    for (let i = 0; i < totalDays; i += 1) {
      const ms = rangeStartMs + i * MS_PER_DAY;
      const dt = new Date(ms);
      const label = `${dt.getUTCMonth() + 1}/${dt.getUTCDate()}`;
      ticks.push({
        key: `d-${ms}`,
        label,
        leftPx: Math.round(i * dayWidthPx),
        widthPx: Math.round(dayWidthPx),
        isToday: ms === todayMs,
      });
    }
  } else if (opts.zoom === "week") {
    for (let i = 0; i < totalDays; i += 7) {
      const ms = rangeStartMs + i * MS_PER_DAY;
      const dt = new Date(ms);
      const daysInSlice = Math.min(7, totalDays - i);
      ticks.push({
        key: `w-${ms}`,
        label: `${dt.getUTCMonth() + 1}/${dt.getUTCDate()}`,
        leftPx: Math.round(i * dayWidthPx),
        widthPx: Math.round(daysInSlice * dayWidthPx),
        isToday: todayMs >= ms && todayMs < ms + daysInSlice * MS_PER_DAY,
      });
    }
  } else {
    let cursor = rangeStartMs;
    while (cursor <= rangeEndMs) {
      const dt = new Date(cursor);
      const nextMonth = Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 1);
      const sliceEnd = Math.min(nextMonth, rangeEndMs + MS_PER_DAY);
      const startOffsetDays = (cursor - rangeStartMs) / MS_PER_DAY;
      const sliceDays = Math.max(1, (sliceEnd - cursor) / MS_PER_DAY);
      ticks.push({
        key: `m-${dt.getUTCFullYear()}-${dt.getUTCMonth() + 1}`,
        label: `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`,
        leftPx: Math.round(startOffsetDays * dayWidthPx),
        widthPx: Math.round(sliceDays * dayWidthPx),
        isToday: todayMs >= cursor && todayMs < sliceEnd,
      });
      cursor = nextMonth;
    }
  }

  const todayOffsetPx =
    todayMs >= rangeStartMs && todayMs <= rangeEndMs
      ? Math.round(((todayMs - rangeStartMs) / MS_PER_DAY) * dayWidthPx)
      : null;

  const bars: GanttBarLayout[] = records.map((rec, idx) => {
    const span = spans[idx];
    if (!span) {
      return { record: rec, span: null, leftPx: 0, widthPx: 0, isMilestone: false };
    }
    const leftDays = (span.startMs - rangeStartMs) / MS_PER_DAY;
    const durationDays = Math.max(1, Math.round((span.endMs - span.startMs) / MS_PER_DAY) + 1);
    return {
      record: rec,
      span,
      leftPx: Math.round(leftDays * dayWidthPx),
      widthPx: span.isMilestone ? 16 : Math.max(20, Math.round(durationDays * dayWidthPx)),
      isMilestone: span.isMilestone,
    };
  });

  return {
    zoom: opts.zoom,
    rangeStartMs,
    rangeEndMs,
    totalWidthPx,
    dayWidthPx,
    todayOffsetPx,
    ticks,
    bars,
  };
}

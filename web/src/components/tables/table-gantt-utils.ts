/**
 * Pure field-resolution and task-projection helpers for `TablesGanttView`.
 *
 * Strictly free of `@/` path aliases so `node --test` can import directly.
 */

import {
  addDays,
  compareDateKeys,
  parseFlexibleDateInput,
  type DateKey,
} from "../../lib/calendar-grid.ts";
import {
  getRecordFieldValue,
  type GanttViewConfig,
  type GanttZoomScale,
} from "../../lib/tables-ux.ts";
import type { TableField, TableRecord } from "../../types.ts";
import {
  formatCellValue,
  isDateField,
  isFormulaField,
  isSingleSelectField,
  resolveSelectChoice,
} from "./table-format.ts";

export interface ResolvedGanttFields {
  dateFields: TableField[];
  startField: TableField | null;
  endField: TableField | null;
  titleField: TableField | null;
  colorField: TableField | null;
}

export interface GanttTaskProjection {
  id: string;
  record: TableRecord;
  title: string;
  start: DateKey;
  end: DateKey;
  durationDays: number;
  statusLabel?: string;
  statusColor?: string;
}

const END_DATE_HINT = /(?:end|due|finish|deadline|eta|until|结束|截止|到期)/i;

export function resolveGanttFields(
  fields: ReadonlyArray<TableField>,
  config: GanttViewConfig = {},
): ResolvedGanttFields {
  const dateFields = fields.filter((f) => isDateField(f));

  const startField =
    (config.start_date_field
      ? dateFields.find((f) => f.field_key === config.start_date_field)
      : undefined) ??
    dateFields[0] ??
    null;

  let endField: TableField | null = null;
  if (config.end_date_field === "__none__") {
    endField = null;
  } else if (config.end_date_field) {
    endField =
      dateFields.find(
        (f) => f.field_key === config.end_date_field && f.field_key !== startField?.field_key,
      ) ?? null;
  } else if (startField && dateFields.length > 1) {
    endField =
      dateFields.find(
        (f) =>
          f.field_key !== startField.field_key &&
          (END_DATE_HINT.test(f.field_key) || END_DATE_HINT.test(f.name)),
      ) ??
      dateFields.find((f) => f.field_key !== startField.field_key) ??
      null;
  }

  const titleField =
    (config.title_field ? fields.find((f) => f.field_key === config.title_field) : undefined) ??
    fields.find(
      (f) =>
        f.field_key !== startField?.field_key &&
        f.field_key !== endField?.field_key &&
        !isFormulaField(f) &&
        f.type !== "auto_number" &&
        f.type !== "checkbox",
    ) ??
    fields[0] ??
    null;

  const colorField =
    config.color_field === "__none__"
      ? null
      : ((config.color_field
          ? fields.find((f) => f.field_key === config.color_field && isSingleSelectField(f))
          : undefined) ??
        fields.find((f) => isSingleSelectField(f)) ??
        null);

  return { dateFields, startField, endField, titleField, colorField };
}

function diffDaysInclusive(start: DateKey, end: DateKey): number {
  const msA = Date.parse(`${start}T00:00:00Z`);
  const msB = Date.parse(`${end}T00:00:00Z`);
  if (!Number.isFinite(msA) || !Number.isFinite(msB)) return 1;
  return Math.max(1, Math.round((msB - msA) / 86_400_000) + 1);
}

/**
 * Projects table records into Gantt task bars with guaranteed `start <= end`.
 */
export function projectRecordsToGanttTasks(
  records: ReadonlyArray<TableRecord>,
  resolved: ResolvedGanttFields,
  locale: string,
): {
  tasks: GanttTaskProjection[];
  unscheduledCount: number;
  minDate: DateKey | null;
  maxDate: DateKey | null;
} {
  if (!resolved.startField) {
    return { tasks: [], unscheduledCount: records.length, minDate: null, maxDate: null };
  }

  const tasks: GanttTaskProjection[] = [];
  let unscheduledCount = 0;
  let minDate: DateKey | null = null;
  let maxDate: DateKey | null = null;

  for (const record of records) {
    const parsedStart = parseFlexibleDateInput(getRecordFieldValue(record, resolved.startField));
    if (!parsedStart) {
      unscheduledCount += 1;
      continue;
    }

    let endKey: DateKey = addDays(parsedStart.dateKey, 2);
    if (resolved.endField) {
      const parsedEnd = parseFlexibleDateInput(getRecordFieldValue(record, resolved.endField));
      if (parsedEnd) {
        endKey =
          compareDateKeys(parsedEnd.dateKey, parsedStart.dateKey) >= 0
            ? parsedEnd.dateKey
            : parsedStart.dateKey;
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

    let statusLabel: string | undefined;
    let statusColor: string | undefined;
    if (resolved.colorField) {
      const choice = resolveSelectChoice(
        resolved.colorField,
        getRecordFieldValue(record, resolved.colorField),
        locale,
      );
      if (choice) {
        statusLabel = choice.displayLabel;
        statusColor = choice.color;
      }
    }

    if (!minDate || compareDateKeys(parsedStart.dateKey, minDate) < 0) {
      minDate = parsedStart.dateKey;
    }
    if (!maxDate || compareDateKeys(endKey, maxDate) > 0) {
      maxDate = endKey;
    }

    tasks.push({
      id: record.id,
      record,
      title,
      start: parsedStart.dateKey,
      end: endKey,
      durationDays: diffDaysInclusive(parsedStart.dateKey, endKey),
      statusLabel,
      statusColor,
    });
  }

  return { tasks, unscheduledCount, minDate, maxDate };
}

/**
 * Builds VisActor `vtable-gantt` `timelineHeader.scales` for day / week / month zoom modes.
 */
export function buildGanttTimelineScales(zoom: GanttZoomScale): {
  colWidth: number;
  scales: Array<{ unit: "month" | "week" | "day"; step: number }>;
} {
  if (zoom === "day") {
    return {
      colWidth: 44,
      scales: [
        { unit: "month", step: 1 },
        { unit: "day", step: 1 },
      ],
    };
  }
  if (zoom === "month") {
    return {
      colWidth: 72,
      scales: [{ unit: "month", step: 1 }],
    };
  }
  return {
    colWidth: 56,
    scales: [
      { unit: "month", step: 1 },
      { unit: "week", step: 1 },
    ],
  };
}

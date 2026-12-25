/**
 * Pure field-selection and card-projection helpers for `TablesGalleryView`.
 *
 * Kept strictly free of `@/` path aliases so `node --test` can import it directly.
 */

import {
  classifyCellAnomaly,
  getRecordFieldValue,
  hasSourceAnchor,
  type AnomalyLevel,
} from "../../lib/tables-ux.ts";
import type { TableField, TableRecord } from "../../types.ts";
import {
  formatCellValue,
  isFormulaField,
  isSingleSelectField,
  normalizeCellSource,
  resolveSelectChoice,
  type SelectToneColor,
} from "./table-format.ts";

export interface ResolvedGalleryFields {
  titleField: TableField | null;
  statusField: TableField | null;
  summaryFields: TableField[];
}

export interface GalleryCardFieldItem {
  field: TableField;
  value: unknown;
  isCritical: boolean;
  isWarning: boolean;
}

export interface GalleryCardModel {
  record: TableRecord;
  title: string;
  statusChoice: {
    value: string;
    label: string;
    color: SelectToneColor;
  } | null;
  anomalyLevel: AnomalyLevel;
  anomalyCount: number;
  sourceCount: number;
  summaryItems: GalleryCardFieldItem[];
}

const MAX_GALLERY_SUMMARY_FIELDS = 5;

function isNonEmptyFieldValue(value: unknown): boolean {
  if (value === null || value === undefined || value === "") return false;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

/**
 * Selects canonical title, primary status badge, and key summary fields for gallery cards.
 */
export function resolveGalleryFields(
  allFields: ReadonlyArray<TableField>,
  visibleFields?: ReadonlyArray<TableField>,
): ResolvedGalleryFields {
  const pool = visibleFields && visibleFields.length > 0 ? visibleFields : allFields;
  if (pool.length === 0) {
    return { titleField: null, statusField: null, summaryFields: [] };
  }

  const titleField =
    pool.find(
      (f) =>
        !isFormulaField(f) &&
        f.type !== "auto_number" &&
        f.type !== "checkbox" &&
        !isSingleSelectField(f),
    ) ??
    pool.find((f) => !isFormulaField(f) && f.type !== "auto_number") ??
    pool[0] ??
    null;

  const statusField = pool.find((f) => f.id !== titleField?.id && isSingleSelectField(f)) ?? null;

  const excludedIds = new Set(
    [titleField?.id, statusField?.id].filter((id): id is string => Boolean(id)),
  );
  const summaryFields = pool
    .filter((f) => !excludedIds.has(f.id) && f.type !== "auto_number")
    .slice(0, MAX_GALLERY_SUMMARY_FIELDS);

  return { titleField, statusField, summaryFields };
}

/**
 * Projects a single table record into a structured, display-ready gallery card model.
 */
export function buildGalleryCardModel(
  record: TableRecord,
  allFields: ReadonlyArray<TableField>,
  resolved: ResolvedGalleryFields,
  locale: "zh-CN" | "en",
): GalleryCardModel {
  let title = "";
  if (resolved.titleField) {
    const rawTitle = getRecordFieldValue(record, resolved.titleField);
    if (isNonEmptyFieldValue(rawTitle)) {
      title = formatCellValue(resolved.titleField, rawTitle, record, locale);
    }
  }
  if (!title || title === "—") {
    title = `#${record.auto_number}`;
  }

  let statusChoice: GalleryCardModel["statusChoice"] = null;
  if (resolved.statusField) {
    const rawStatus = getRecordFieldValue(record, resolved.statusField);
    const choice = resolveSelectChoice(resolved.statusField, rawStatus, locale);
    if (choice) {
      statusChoice = {
        value: choice.value,
        label: choice.displayLabel,
        color: choice.color,
      };
    }
  }

  let anomalyLevel: AnomalyLevel = "none";
  let anomalyCount = 0;
  let sourceCount = 0;

  for (const field of allFields) {
    const val = getRecordFieldValue(record, field);
    const src = normalizeCellSource(record.cell_sources?.[field.field_key]);
    if (hasSourceAnchor(src)) {
      sourceCount += 1;
    }
    const info = classifyCellAnomaly(field, val, src, locale);
    if (info.isAnomaly) {
      anomalyCount += 1;
      if (info.level === "critical") {
        anomalyLevel = "critical";
      } else if (info.level === "warning" && anomalyLevel === "none") {
        anomalyLevel = "warning";
      }
    }
  }

  const summaryItems: GalleryCardFieldItem[] = [];
  for (const field of resolved.summaryFields) {
    const val = getRecordFieldValue(record, field);
    if (!isNonEmptyFieldValue(val)) continue;
    const src = normalizeCellSource(record.cell_sources?.[field.field_key]);
    const info = classifyCellAnomaly(field, val, src, locale);
    summaryItems.push({
      field,
      value: val,
      isCritical: info.level === "critical",
      isWarning: info.level === "warning",
    });
  }

  return {
    record,
    title,
    statusChoice,
    anomalyLevel,
    anomalyCount,
    sourceCount,
    summaryItems,
  };
}

/**
 * Pure projection, grouping, conditional styling, and Canvas capability helpers
 * for `TablesVTableGrid`.
 *
 * Strictly free of `@/` path aliases and `#hex` color literals so `node --test`
 * can import and verify all functions directly.
 */

import {
  classifyCellAnomaly,
  getRecordFieldValue,
  hasSourceAnchor,
  resolveCellConditionalTone,
  type ConditionalFormatRule,
} from "../../lib/tables-ux.ts";
import type { TableField, TableRecord } from "../../types.ts";
import {
  formatCellValue,
  isFormulaField,
  isNumericFieldType,
  isSingleSelectField,
  normalizeCellSource,
  resolveSelectChoice,
} from "./table-format.ts";
import {
  isAttachmentField,
  isUserField,
  normalizeAttachmentFieldValues,
  normalizeUserFieldValues,
} from "./table-rich-fields.ts";
import { resolveConditionalToneColors, type VTableTonePalette } from "./vtable-tone-theme.ts";

export interface VTableFlatRow {
  __recordId: string;
  __rowIndex: number;
  __autoNumber: string;
  __groupKey?: string;
  [fieldKey: string]: unknown;
}

export interface VTableCellResolvedStyle {
  bgColor?: string;
  color?: string;
  fontWeight?: number;
  textAlign?: "left" | "right" | "center";
  fontFamily?: string;
}

/**
 * Formats a cell value as crisp plain text for Canvas rendering while respecting
 * rich field types (`user`, `attachment`, `single_select`, `currency`, `percent`, etc.).
 */
export function formatVTableCellText(
  field: TableField,
  value: unknown,
  record: TableRecord,
  locale: string,
): string {
  if (value === null || value === undefined || value === "") {
    return field.type === "checkbox" ? "☐" : "—";
  }
  if (field.type === "checkbox") {
    return value === true || value === "true" || value === "1" ? "☑" : "☐";
  }
  if (isUserField(field)) {
    const users = normalizeUserFieldValues(value);
    if (users.length === 0) return "—";
    return users.map((u) => u.display_name || u.username || u.id).join(", ");
  }
  if (isAttachmentField(field)) {
    const items = normalizeAttachmentFieldValues(value);
    if (items.length === 0) return "—";
    return items.map((a) => a.name).join(", ");
  }
  if (isSingleSelectField(field)) {
    const resolved = resolveSelectChoice(field, value, locale);
    if (resolved) return resolved.displayLabel;
  }
  const base = formatCellValue(field, value, record, locale);
  const src = normalizeCellSource(record.cell_sources?.[field.field_key]);
  if (hasSourceAnchor(src)) {
    return `${base} ◈`;
  }
  return base;
}

/**
 * Projects `TableRecord[]` into flat Canvas-ready rows for VisActor `ListTable`.
 */
export function buildVTableFlatRows(
  records: ReadonlyArray<TableRecord>,
  fields: ReadonlyArray<TableField>,
  locale: string,
  groupByField?: TableField | null,
): VTableFlatRow[] {
  const ungroupedLabel = locale.startsWith("zh") ? "未分组" : "Ungrouped";
  return records.map((rec, rowIndex) => {
    const row: VTableFlatRow = {
      __recordId: rec.id,
      __rowIndex: rowIndex,
      __autoNumber: `#${rec.auto_number}`,
    };
    for (const field of fields) {
      const val = getRecordFieldValue(rec, field);
      row[field.field_key] = formatVTableCellText(field, val, rec, locale);
    }
    if (groupByField) {
      const rawGroup = getRecordFieldValue(rec, groupByField);
      if (rawGroup === null || rawGroup === undefined || String(rawGroup).trim() === "") {
        row.__groupKey = ungroupedLabel;
      } else if (isSingleSelectField(groupByField)) {
        row.__groupKey =
          resolveSelectChoice(groupByField, rawGroup, locale)?.displayLabel ?? String(rawGroup);
      } else {
        row.__groupKey = formatVTableCellText(groupByField, rawGroup, rec, locale);
      }
    }
    return row;
  });
}

/**
 * Formats a VTable collapsible group header title showing group label and item count.
 */
export function formatVTableGroupHeader(
  groupValue: unknown,
  childCount: number,
  fieldName: string,
  locale: string,
): string {
  const ungrouped = locale.startsWith("zh") ? "未分组" : "Ungrouped";
  const label =
    groupValue === null || groupValue === undefined || String(groupValue).trim() === ""
      ? ungrouped
      : String(groupValue);
  return `${fieldName}: ${label} (${childCount})`;
}

/**
 * Computes Canvas cell style from Tone UI palette, cell anomalies, and conditional formatting rules.
 */
export function resolveVTableCellStyle(params: {
  record: TableRecord;
  field: TableField;
  fieldMap: ReadonlyMap<string, TableField>;
  conditionalRules?: ReadonlyArray<ConditionalFormatRule>;
  palette: VTableTonePalette;
  locale: "zh-CN" | "en";
}): VTableCellResolvedStyle {
  const { record, field, fieldMap, conditionalRules, palette, locale } = params;
  const val = getRecordFieldValue(record, field);
  const src = normalizeCellSource(record.cell_sources?.[field.field_key]);
  const anomaly = classifyCellAnomaly(field, val, src, locale);
  const condTone = resolveCellConditionalTone(conditionalRules, record, field.field_key, fieldMap);

  const isRightAligned =
    isNumericFieldType(field) ||
    (isFormulaField(field) && typeof val === "number" && Number.isFinite(val));

  const style: VTableCellResolvedStyle = {
    textAlign: field.type === "checkbox" ? "center" : isRightAligned ? "right" : "left",
    fontFamily: isRightAligned ? palette.fontMono : palette.fontSans,
  };

  if (condTone) {
    const colors = resolveConditionalToneColors(condTone, palette);
    style.bgColor = colors.bgColor;
    style.color = colors.color;
    style.fontWeight = 600;
    return style;
  }

  if (anomaly.level === "critical") {
    style.bgColor = palette.dangerSoft;
    style.color = palette.dangerInk;
    style.fontWeight = 600;
    return style;
  }

  if (anomaly.level === "warning") {
    style.bgColor = palette.warningSoft;
    style.color = palette.warningInk;
    style.fontWeight = 500;
    return style;
  }

  if (field.type === "ai") {
    style.color = palette.infoInk;
    return style;
  }

  return style;
}

/**
 * Detects whether a real Canvas 2D context is available in the current runtime.
 * Returns `false` in SSR and headless DOM test environments (like happy-dom) so
 * `TablesVTableGrid` gracefully falls back to the lightweight DOM `TablesGrid`.
 */
export function isCanvas2DSupported(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") return false;
  if (typeof navigator !== "undefined" && /happy-dom|jsdom/i.test(navigator.userAgent)) {
    return false;
  }
  try {
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    return Boolean(ctx && typeof ctx.measureText === "function");
  } catch {
    return false;
  }
}

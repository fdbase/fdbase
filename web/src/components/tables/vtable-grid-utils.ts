/**
 * Pure projection, grouping, conditional styling, and Canvas capability helpers
 * for `TablesVTableGrid`.
 *
 * Strictly free of `@/` path aliases and `#hex` color literals so `node --test`
 * can import and verify all functions directly.
 */

import type { TableColumnSummary } from "../../lib/api-data.ts";
import {
  classifyCellAnomaly,
  computeLocalColumnSummary,
  getRecordFieldValue,
  hasSourceAnchor,
  resolveCellConditionalTone,
  type ColumnSummaryFn,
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
import type { TableCollaboratorPresence } from "./table-realtime-utils.ts";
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
  __selected?: boolean;
  __isSummaryRow?: boolean;
  __groupKey?: string;
  [fieldKey: string]: unknown;
}

export interface VTableCellResolvedStyle {
  bgColor?: string;
  color?: string;
  fontWeight?: number;
  textAlign?: "left" | "right" | "center";
  fontFamily?: string;
  borderColor?: string;
  borderLineWidth?: number;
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
  selectedRowIds?: ReadonlySet<string>,
  aiRunningCells?: ReadonlySet<string>,
): VTableFlatRow[] {
  const ungroupedLabel = locale.startsWith("zh") ? "未分组" : "Ungrouped";
  const aiGeneratingLabel = locale.startsWith("zh") ? "◌ AI 生成中…" : "◌ AI filling…";
  return records.map((rec, rowIndex) => {
    const row: VTableFlatRow = {
      __recordId: rec.id,
      __rowIndex: rowIndex,
      __autoNumber: `#${rec.auto_number}`,
      __selected: Boolean(selectedRowIds?.has(rec.id)),
    };
    for (const field of fields) {
      if (aiRunningCells?.has(`${rec.id}:${field.field_key}`)) {
        row[field.field_key] = aiGeneratingLabel;
        continue;
      }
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

function formatVTableSummaryMetric(
  summary: TableColumnSummary,
  fn: ColumnSummaryFn,
  locale: string,
): string {
  const fmtNum = (n: number | undefined): string => {
    if (typeof n !== "number" || !Number.isFinite(n)) return "—";
    return new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(n);
  };
  switch (fn) {
    case "count":
      return fmtNum(summary.count);
    case "non_empty":
      return fmtNum(summary.non_empty_count);
    case "empty":
      return fmtNum(summary.empty_count);
    case "percent_filled":
      return `${summary.percent_filled.toFixed(1)}%`;
    case "sum":
      return fmtNum(summary.sum);
    case "avg":
      return fmtNum(summary.avg);
    case "min":
      return fmtNum(summary.min);
    case "max":
      return fmtNum(summary.max);
    default:
      return "";
  }
}

/**
 * Builds a bottom-frozen summary row for VTable Canvas mode when any column summary is enabled.
 */
export function buildVTableSummaryRow(params: {
  records: ReadonlyArray<TableRecord>;
  fields: ReadonlyArray<TableField>;
  summaries?: Readonly<Record<string, ColumnSummaryFn>>;
  serverColumnSummaries?: Readonly<Record<string, TableColumnSummary>>;
  showSummaries?: boolean;
  locale: string;
}): VTableFlatRow | null {
  const { records, fields, summaries = {}, serverColumnSummaries, showSummaries, locale } = params;
  const hasExplicit = Object.values(summaries).some((fn) => fn && fn !== "none");
  if (!showSummaries && !hasExplicit) return null;

  const summaryLabel = locale.startsWith("zh") ? "汇总" : "Σ";
  const row: VTableFlatRow = {
    __recordId: "__summary__",
    __rowIndex: -1,
    __autoNumber: summaryLabel,
    __selected: false,
    __isSummaryRow: true,
  };
  for (const field of fields) {
    const configured = summaries[field.field_key];
    const effectiveFn: ColumnSummaryFn =
      configured ?? (showSummaries ? (isNumericFieldType(field) ? "sum" : "count") : "none");
    if (!effectiveFn || effectiveFn === "none") {
      row[field.field_key] = "";
      continue;
    }
    const summaryData =
      serverColumnSummaries?.[field.field_key] ?? computeLocalColumnSummary(field, records);
    const valStr = formatVTableSummaryMetric(summaryData, effectiveFn, locale);
    row[field.field_key] = valStr ? `${effectiveFn.toUpperCase()}: ${valStr}` : "—";
  }
  return row;
}

/**
 * Finds the first active remote collaborator focusing or editing a given cell.
 */
export function resolvePeerForCell(
  peers: ReadonlyArray<TableCollaboratorPresence> | undefined,
  recordId: string,
  fieldKey: string,
): TableCollaboratorPresence | null {
  if (!peers || peers.length === 0) return null;
  for (const peer of peers) {
    if (peer.record_id === recordId && peer.field_key === fieldKey) {
      return peer;
    }
  }
  return null;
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
  activePeer?: TableCollaboratorPresence | null;
  isAiRunning?: boolean;
}): VTableCellResolvedStyle {
  const { record, field, fieldMap, conditionalRules, palette, locale, activePeer, isAiRunning } =
    params;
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

  if (isAiRunning) {
    style.bgColor = palette.infoSoft;
    style.color = palette.infoInk;
    style.fontWeight = 500;
    return style;
  }

  if (activePeer) {
    style.bgColor = activePeer.editing ? palette.accentSoft : palette.infoSoft;
    style.borderColor = activePeer.editing ? palette.accent : palette.infoInk;
    style.borderLineWidth = 2;
  }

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

import type { TableColumnSummary } from "../../lib/api-data.ts";
import {
  computeLocalColumnSummary,
  getRecordFieldValue,
  type ColumnSummaryFn,
  type GridSelectionRange,
} from "../../lib/tables-ux.ts";
import type { TableField, TableRecord } from "../../types.ts";
import {
  formatCellValue,
  formatCurrencyAmount,
  isFormulaField,
  isNumericFieldType,
  normalizePercentDisplayNumber,
  rawEditValue,
  resolveFieldCurrencyCode,
} from "./table-format.ts";

export interface TableSortState {
  fieldKey: string;
  dir: "asc" | "desc";
}

export interface GridColumnEntry {
  field: TableField;
  colIdx: number;
}

export interface ColumnVirtualWindow {
  frozenCols: GridColumnEntry[];
  scrollableCols: GridColumnEntry[];
  leftSpacerWidth: number;
  rightSpacerWidth: number;
}

export interface RowVirtualWindow {
  totalVirtualHeight: number;
  startIndex: number;
  endIndex: number;
  topSpacerHeight: number;
  bottomSpacerHeight: number;
}

export interface NormalizedCellBounds {
  minRow: number;
  maxRow: number;
  minCol: number;
  maxCol: number;
}

export interface GridCellCoord {
  row: number;
  col: number;
}

export interface FormattedSummaryDisplay {
  prefix: string;
  value: string;
}

export interface GridSummaryLabels {
  count: string;
  nonEmpty: string;
  empty: string;
  filledPct: string;
  sum: string;
  avg: string;
  min: string;
  max: string;
}

export const VIRTUAL_OVERSCAN = 8;
export const INDEX_COL_WIDTH = 80;
export const ADD_COL_WIDTH = 44;
export const COL_VIRTUAL_THRESHOLD = 14;
export const COL_VIRTUAL_OVERSCAN = 3;
export const MIN_COL_WIDTH = 88;
export const MAX_COL_WIDTH = 640;

export function getDefaultColumnWidth(field: TableField): number {
  switch (field.type) {
    case "checkbox":
      return 96;
    case "auto_number":
      return 92;
    case "percent":
      return 144;
    case "number":
      return 132;
    case "currency":
      return 152;
    case "date":
      return 136;
    case "datetime":
      return 168;
    case "single_select":
    case "select":
      return 156;
    case "multi_select":
    case "url":
    case "email":
    case "link":
    case "relation":
      return 204;
    case "long_text":
      return 240;
    default:
      return 184;
  }
}

export function getDefaultSummaryFn(field: TableField, idx: number): ColumnSummaryFn {
  if (idx === 0) return "count";
  if (field.type === "currency" || field.type === "number") return "sum";
  if (field.type === "percent") return "avg";
  return "none";
}

export function isNumericSummaryCapable(field: TableField): boolean {
  return isNumericFieldType(field) || field.type === "formula" || field.type === "rollup";
}

export function computeTotalTableWidth(
  fields: ReadonlyArray<TableField>,
  getColWidth: (field: TableField) => number,
  hasQuickAddCol: boolean,
): number {
  const dataCols = fields.reduce((acc, f) => acc + getColWidth(f), 0);
  return INDEX_COL_WIDTH + dataCols + (hasQuickAddCol ? ADD_COL_WIDTH : 0);
}

/**
 * Column virtualization for wide tables (>14 columns) keeps DOM bounded while preserving sticky col 0.
 */
export function computeColumnVirtualWindow(params: {
  fields: ReadonlyArray<TableField>;
  freezePrimary: boolean;
  getColWidth: (field: TableField) => number;
  scrollLeft: number;
  viewportWidth: number;
}): ColumnVirtualWindow {
  const { fields, freezePrimary, getColWidth, scrollLeft, viewportWidth } = params;

  if (fields.length <= COL_VIRTUAL_THRESHOLD) {
    const hasFrozen = freezePrimary && fields.length > 0;
    return {
      frozenCols: hasFrozen ? [{ field: fields[0], colIdx: 0 }] : [],
      scrollableCols: fields.slice(hasFrozen ? 1 : 0).map((field, i) => ({
        field,
        colIdx: hasFrozen ? i + 1 : i,
      })),
      leftSpacerWidth: 0,
      rightSpacerWidth: 0,
    };
  }

  const startOffset = freezePrimary ? 1 : 0;
  const frozenCols = freezePrimary ? [{ field: fields[0], colIdx: 0 }] : [];
  const frozenWidth = freezePrimary ? getColWidth(fields[0]) : 0;
  const visibleStartX = Math.max(0, scrollLeft);
  const visibleEndX = visibleStartX + Math.max(320, viewportWidth - INDEX_COL_WIDTH - frozenWidth);

  const offsets: number[] = [];
  let cursor = 0;
  for (let i = startOffset; i < fields.length; i += 1) {
    offsets.push(cursor);
    cursor += getColWidth(fields[i]);
  }

  let firstVis = 0;
  while (
    firstVis < offsets.length - 1 &&
    offsets[firstVis] + getColWidth(fields[startOffset + firstVis]) < visibleStartX
  ) {
    firstVis += 1;
  }
  let lastVis = firstVis;
  while (lastVis < offsets.length - 1 && offsets[lastVis] < visibleEndX) {
    lastVis += 1;
  }

  const winStart = Math.max(0, firstVis - COL_VIRTUAL_OVERSCAN);
  const winEnd = Math.min(offsets.length - 1, lastVis + COL_VIRTUAL_OVERSCAN);

  const leftSpacerWidth = offsets[winStart] ?? 0;
  const rightEndX = (offsets[winEnd] ?? 0) + getColWidth(fields[startOffset + winEnd]);
  const rightSpacerWidth = Math.max(0, cursor - rightEndX);

  const scrollableCols: GridColumnEntry[] = [];
  for (let i = winStart; i <= winEnd; i += 1) {
    const colIdx = startOffset + i;
    scrollableCols.push({ field: fields[colIdx], colIdx });
  }

  return {
    frozenCols,
    scrollableCols,
    leftSpacerWidth,
    rightSpacerWidth,
  };
}

export function computeRowVirtualWindow(
  totalRows: number,
  scrollTop: number,
  viewportHeight: number,
  rowHeight: number,
  overscan = VIRTUAL_OVERSCAN,
): RowVirtualWindow {
  const safeRowHeight = Math.max(1, rowHeight);
  const totalVirtualHeight = totalRows * safeRowHeight;
  const startIndex = Math.max(0, Math.floor(scrollTop / safeRowHeight) - overscan);
  const visibleCount = Math.ceil(viewportHeight / safeRowHeight) + overscan * 2;
  const endIndex = Math.min(totalRows, startIndex + visibleCount);
  const topSpacerHeight = startIndex * safeRowHeight;
  const bottomSpacerHeight = Math.max(0, (totalRows - endIndex) * safeRowHeight);

  return {
    totalVirtualHeight,
    startIndex,
    endIndex,
    topSpacerHeight,
    bottomSpacerHeight,
  };
}

export function computeTotalColSpan(
  columnWindow: ColumnVirtualWindow,
  hasQuickAddCol: boolean,
): number {
  return (
    1 +
    columnWindow.frozenCols.length +
    (columnWindow.leftSpacerWidth > 0 ? 1 : 0) +
    columnWindow.scrollableCols.length +
    (columnWindow.rightSpacerWidth > 0 ? 1 : 0) +
    (hasQuickAddCol ? 1 : 0)
  );
}

export function clampColumnResizeWidth(startWidth: number, deltaX: number): number {
  return Math.max(MIN_COL_WIDTH, Math.min(MAX_COL_WIDTH, Math.round(startWidth + deltaX)));
}

export function computeAutoFitColumnWidth(
  field: TableField,
  visibleRows: ReadonlyArray<TableRecord>,
  locale = "en",
): number {
  let maxChars = field.name.length + 4;
  for (const rec of visibleRows) {
    const text = formatCellValue(field, getRecordFieldValue(rec, field), rec, locale);
    if (text.length > maxChars) maxChars = text.length;
  }
  return Math.max(108, Math.min(420, Math.round(maxChars * 8.5 + 40)));
}

export function isGridCellInSelection(
  range: NormalizedCellBounds | null,
  rowIdx: number,
  colIdx: number,
): boolean {
  if (!range) return false;
  return (
    rowIdx >= range.minRow &&
    rowIdx <= range.maxRow &&
    colIdx >= range.minCol &&
    colIdx <= range.maxCol
  );
}

export function isCellReadOnly(field: TableField, record: TableRecord): boolean {
  return isFormulaField(field) || field.type === "auto_number" || Boolean(record.locked);
}

export function isInlineTextEditableCell(field: TableField, record: TableRecord): boolean {
  return !isCellReadOnly(field, record) && field.type !== "checkbox";
}

export function findFirstEditableColumnIndex(fields: ReadonlyArray<TableField>): number {
  const firstEditableIdx = fields.findIndex(
    (f) => !isFormulaField(f) && f.type !== "auto_number" && f.type !== "checkbox",
  );
  return firstEditableIdx >= 0 ? firstEditableIdx : 0;
}

export function resolveNextCellAfterMove(
  rowIdx: number,
  colIdx: number,
  deltaCol: number,
  deltaRow: number,
  rowCount: number,
  colCount: number,
): GridCellCoord | null {
  let nextRow = rowIdx + deltaRow;
  let nextCol = colIdx + deltaCol;
  if (nextCol >= colCount) {
    nextCol = 0;
    nextRow += 1;
  } else if (nextCol < 0) {
    nextCol = Math.max(0, colCount - 1);
    nextRow -= 1;
  }
  if (nextRow >= 0 && nextRow < rowCount && nextCol >= 0 && nextCol < colCount) {
    return { row: nextRow, col: nextCol };
  }
  return null;
}

export function computeScrollTopForRow(
  rowIdx: number,
  rowHeight: number,
  currentScrollTop: number,
  clientHeight: number,
  headerHeight = 40,
  footerHeight = 36,
): number | null {
  const rowTop = rowIdx * rowHeight;
  const rowBottom = rowTop + rowHeight;
  const viewInner = Math.max(rowHeight, clientHeight - headerHeight - footerHeight);
  const visibleBottom = currentScrollTop + viewInner;
  if (rowTop < currentScrollTop) {
    return rowTop;
  }
  if (rowBottom > visibleBottom) {
    return Math.max(0, rowBottom - viewInner);
  }
  return null;
}

export function resolveCopyRange(
  normalizedRange: NormalizedCellBounds | null,
  focusedCell: GridCellCoord | null,
): NormalizedCellBounds | null {
  if (normalizedRange) return normalizedRange;
  if (!focusedCell) return null;
  return {
    minRow: focusedCell.row,
    maxRow: focusedCell.row,
    minCol: focusedCell.col,
    maxCol: focusedCell.col,
  };
}

export function resolvePasteStart(
  normalizedRange: NormalizedCellBounds | null,
  focusedCell: GridCellCoord | null,
): { startRow: number; startCol: number } | null {
  if (normalizedRange) {
    return { startRow: normalizedRange.minRow, startCol: normalizedRange.minCol };
  }
  if (focusedCell) {
    return { startRow: focusedCell.row, startCol: focusedCell.col };
  }
  return null;
}

export function buildSelectionCopyMatrix(
  records: ReadonlyArray<TableRecord>,
  fields: ReadonlyArray<TableField>,
  range: NormalizedCellBounds,
): { matrix: string[][]; count: number } {
  const matrix: string[][] = [];
  let count = 0;
  for (let r = range.minRow; r <= range.maxRow; r += 1) {
    const rec = records[r];
    if (!rec) continue;
    const line: string[] = [];
    for (let c = range.minCol; c <= range.maxCol; c += 1) {
      const field = fields[c];
      if (!field) continue;
      const raw = rawEditValue(field, getRecordFieldValue(rec, field));
      line.push(raw);
      count += 1;
    }
    matrix.push(line);
  }
  return { matrix, count };
}

export function isMultiCellRange(range: GridSelectionRange | null): boolean {
  if (!range) return false;
  return range.startRow !== range.endRow || range.startCol !== range.endCol;
}

export function computeNextSortState(
  current: TableSortState | null,
  fieldKey: string,
): TableSortState | null {
  if (current?.fieldKey !== fieldKey) return { fieldKey, dir: "asc" };
  if (current.dir === "asc") return { fieldKey, dir: "desc" };
  return null;
}

export function computeEffectiveColumnSummaries(
  fields: ReadonlyArray<TableField>,
  records: ReadonlyArray<TableRecord>,
  serverColumnSummaries?: Readonly<Record<string, TableColumnSummary>>,
): Map<string, TableColumnSummary> {
  const map = new Map<string, TableColumnSummary>();
  for (const f of fields) {
    const srv = serverColumnSummaries?.[f.field_key];
    if (srv) {
      map.set(f.field_key, srv);
    } else {
      map.set(f.field_key, computeLocalColumnSummary(f, records));
    }
  }
  return map;
}

export function formatSummaryDisplay(
  field: TableField,
  fn: ColumnSummaryFn,
  summary: TableColumnSummary | undefined,
  sampleRecord: TableRecord | undefined,
  locale: string,
  labels: GridSummaryLabels,
): FormattedSummaryDisplay | null {
  if (fn === "none" || !summary) return null;
  if (fn === "count") {
    return {
      prefix: labels.count,
      value: new Intl.NumberFormat(locale).format(summary.count),
    };
  }
  if (fn === "non_empty") {
    return {
      prefix: labels.nonEmpty,
      value: new Intl.NumberFormat(locale).format(summary.non_empty_count),
    };
  }
  if (fn === "empty") {
    return {
      prefix: labels.empty,
      value: new Intl.NumberFormat(locale).format(summary.empty_count),
    };
  }
  if (fn === "percent_filled") {
    return {
      prefix: labels.filledPct,
      value: `${summary.percent_filled.toFixed(0)}%`,
    };
  }
  const rawNum =
    fn === "sum"
      ? summary.sum
      : fn === "avg"
        ? summary.avg
        : fn === "min"
          ? summary.min
          : summary.max;
  const prefix =
    fn === "sum" ? labels.sum : fn === "avg" ? labels.avg : fn === "min" ? labels.min : labels.max;

  if (typeof rawNum !== "number" || !Number.isFinite(rawNum)) {
    return { prefix, value: "—" };
  }
  if (field.type === "currency" || typeof field.options?.currency === "string") {
    const cur = resolveFieldCurrencyCode(field, sampleRecord);
    return { prefix, value: formatCurrencyAmount(rawNum, cur, locale) };
  }
  if (
    field.type === "percent" ||
    field.field_key.toLowerCase().includes("margin") ||
    field.name.includes("毛利")
  ) {
    const pct = normalizePercentDisplayNumber(rawNum) ?? rawNum;
    return { prefix, value: `${pct.toFixed(1)}%` };
  }
  return {
    prefix,
    value: new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(rawNum),
  };
}

export function clampContextMenuPosition(
  x: number,
  y: number,
  viewportWidth: number,
  viewportHeight: number,
): { left: number; top: number } {
  return {
    left: Math.max(0, Math.min(x, viewportWidth - 210)),
    top: Math.max(0, Math.min(y, viewportHeight - 200)),
  };
}

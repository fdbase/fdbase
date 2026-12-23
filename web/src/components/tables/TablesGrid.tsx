import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Calculator,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  FunctionSquare,
  Link2,
  LocateFixed,
  Lock,
  MoreHorizontal,
  Pencil,
  Plus,
  Trash2,
} from "lucide-react";
import {
  Fragment,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneDropdownMenu, type ToneDropdownMenuItem } from "@/components/ui/dropdown-menu";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { ToneStatusIcon } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneSpinner } from "@/components/ui/spinner";
import { ToneSwitch } from "@/components/ui/switch";
import {
  ToneTable,
  ToneTableBody,
  ToneTableCell,
  ToneTableFooter,
  ToneTableHead,
  ToneTableHeader,
  ToneTableRow,
} from "@/components/ui/table";
import { toneToast } from "@/components/ui/toaster";
import { ToneTooltip } from "@/components/ui/tooltip";
import {
  SearchRadarIllustration,
  TablesMatrixIllustration,
} from "@/components/visuals/WorkspaceIllustrations";
import { type TableColumnSummary, useDataT } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import {
  type AnomalyFilterMode,
  type AnomalyLevel,
  type ColumnSummaryFn,
  type GridSelectionRange,
  TABLE_ROW_HEIGHT_BY_DENSITY,
  type TableRowDensity,
  classifyCellAnomaly,
  computeLocalColumnSummary,
  getRecordFieldValue,
  getRowAnomalyLevel,
  hasSourceAnchor,
  normalizeGridSelection,
  parseSpreadsheetClipboard,
  resolveInlineEditKeyAction,
  serializeCellsToTsv,
} from "@/lib/tables-ux";
import { toneCn } from "@/lib/tone-cn";
import type { CellSource, TableField, TableFieldType, TableRecord } from "@/types";
import { InlineSelectCellPopover, TableCellDisplay } from "./table-cells";
import {
  extractFriendlySourceName,
  formatCellValue,
  formatCurrencyAmount,
  getFormulaExpr,
  isFormulaField,
  isMultiSelectField,
  isNumericFieldType,
  isSingleSelectField,
  normalizeCellSource,
  normalizePercentDisplayNumber,
  rawEditValue,
  resolveFieldCurrencyCode,
} from "./table-format";
import { QuickAddFieldPopover } from "./TableToolbarPopovers";

export interface TableSortState {
  fieldKey: string;
  dir: "asc" | "desc";
}

interface EditingCellState {
  recordId: string;
  fieldKey: string;
  draft: string;
}

interface TablesGridProps {
  fields: TableField[];
  records: TableRecord[];
  hasSearchQuery?: boolean;
  hasActiveFilters?: boolean;
  resetScrollKey?: string;
  anomalyFilter: AnomalyFilterMode;
  sortState: TableSortState | null;
  selectedRowIds: ReadonlySet<string>;
  savingCellKey: string | null;
  rowDensity?: TableRowDensity;
  freezePrimary?: boolean;
  columnWidths?: Readonly<Record<string, number>>;
  summaries?: Readonly<Record<string, ColumnSummaryFn>>;
  serverColumnSummaries?: Readonly<Record<string, TableColumnSummary>>;
  totalRecords?: number;
  relationLabels?: ReadonlyMap<string, string>;
  onChangeSort: (next: TableSortState | null) => void;
  onChangeColumnWidth?: (fieldKey: string, width: number) => void;
  onChangeColumnSummary?: (fieldKey: string, fn: ColumnSummaryFn) => void;
  onHideField?: (fieldKey: string) => void;
  onToggleSelectRow: (recordId: string, checked: boolean) => void;
  onToggleSelectAll: (checked: boolean) => void;
  onCommitCell: (
    record: TableRecord,
    field: TableField,
    nextRaw: string,
  ) => Promise<boolean | void>;
  onCommitMultiSelect?: (
    record: TableRecord,
    field: TableField,
    nextValues: string[],
  ) => Promise<boolean | void>;
  onPasteMatrix?: (startRow: number, startCol: number, matrix: string[][]) => Promise<void>;
  onClearRange?: (range: GridSelectionRange) => Promise<void>;
  onToggleCheckbox: (record: TableRecord, field: TableField, next: boolean) => Promise<void>;
  onOpenRecordDetail: (record: TableRecord) => void;
  onDuplicateRecord?: (record: TableRecord) => void;
  onCopyRecordRef?: (record: TableRecord) => void;
  onDeleteRecord?: (record: TableRecord) => void;
  onOpenSourceInspector: (params: {
    rowLabel: string;
    fieldName: string;
    displayValue: string;
    source: CellSource;
    anomalyLevel: AnomalyLevel;
    anomalyReason?: string;
  }) => void;
  onOpenDiffSheetForException: () => void;
  onEditField: (field: TableField) => void;
  onDeleteField: (field: TableField) => void;
  onQuickCreateField?: (payload: {
    field_key: string;
    name: string;
    type: TableFieldType;
    options: Record<string, unknown>;
    sensitive: boolean;
  }) => Promise<void>;
  onOpenAdvancedAddField?: () => void;
  onResetAnomalyFilter: () => void;
  onClearSearch?: () => void;
  onClearFilters?: () => void;
  onQuickAddRow: () => Promise<void> | void;
}

const VIRTUAL_OVERSCAN = 8;
const INDEX_COL_WIDTH = 80;
const ADD_COL_WIDTH = 44;

function getDefaultColumnWidth(field: TableField): number {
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

function getDefaultSummaryFn(field: TableField, idx: number): ColumnSummaryFn {
  if (idx === 0) return "count";
  if (field.type === "currency" || field.type === "number") return "sum";
  if (field.type === "percent") return "avg";
  return "none";
}

function isNumericSummaryCapable(field: TableField): boolean {
  return isNumericFieldType(field) || field.type === "formula" || field.type === "rollup";
}

const COL_VIRTUAL_THRESHOLD = 14;
const COL_VIRTUAL_OVERSCAN = 3;

interface DelegatedContextMenuState {
  x: number;
  y: number;
  record: TableRecord;
}

interface MemoizedGridRowWrapperProps {
  recordId: string;
  isSelected: boolean;
  rowHeight: number;
  onContextMenu: (e: ReactMouseEvent<HTMLTableRowElement>) => void;
  children: React.ReactNode;
}

const MemoizedGridRowWrapper = memo(function MemoizedGridRowWrapper({
  isSelected,
  rowHeight,
  onContextMenu,
  children,
}: MemoizedGridRowWrapperProps) {
  return (
    <ToneTableRow
      data-state={isSelected ? "selected" : undefined}
      style={{ height: `${rowHeight}px` }}
      onContextMenu={onContextMenu}
      className="group/row"
    >
      {children}
    </ToneTableRow>
  );
});

export function TablesGrid({
  fields,
  records,
  hasSearchQuery = false,
  hasActiveFilters = false,
  resetScrollKey,
  anomalyFilter,
  sortState,
  selectedRowIds,
  savingCellKey,
  rowDensity = "default",
  freezePrimary = true,
  columnWidths = {},
  summaries = {},
  serverColumnSummaries,
  totalRecords,
  relationLabels,
  onChangeSort,
  onChangeColumnWidth,
  onChangeColumnSummary,
  onHideField,
  onToggleSelectRow,
  onToggleSelectAll,
  onCommitCell,
  onCommitMultiSelect,
  onPasteMatrix,
  onClearRange,
  onToggleCheckbox,
  onOpenRecordDetail,
  onDuplicateRecord,
  onCopyRecordRef,
  onDeleteRecord,
  onOpenSourceInspector,
  onOpenDiffSheetForException,
  onEditField,
  onDeleteField,
  onQuickCreateField,
  onOpenAdvancedAddField,
  onResetAnomalyFilter,
  onClearSearch,
  onClearFilters,
  onQuickAddRow,
}: TablesGridProps) {
  const { locale, toneLocale, t } = useI18n();
  const td = useDataT();

  const containerRef = useRef<HTMLDivElement | null>(null);
  const [scrollState, setScrollState] = useState<{ key?: string; top: number; left: number }>({
    key: resetScrollKey,
    top: 0,
    left: 0,
  });
  const scrollRafRef = useRef<number | null>(null);
  const pendingScrollRef = useRef<{ top: number; left: number } | null>(null);
  const [viewportHeight, setViewportHeight] = useState(520);
  const [viewportWidth, setViewportWidth] = useState(1280);
  const [rowContextMenu, setRowContextMenu] = useState<DelegatedContextMenuState | null>(null);
  const [editingState, setEditingState] = useState<{
    key?: string;
    cell: EditingCellState | null;
  }>({ key: resetScrollKey, cell: null });
  const [focusedCell, setFocusedCell] = useState<{ row: number; col: number } | null>(null);
  const [selectionRange, setSelectionRange] = useState<GridSelectionRange | null>(null);
  const [liveWidths, setLiveWidths] = useState<Record<string, number>>({});
  const [resizingKey, setResizingKey] = useState<string | null>(null);
  const [addingRow, setAddingRow] = useState(false);

  const isComposingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);
  const skipNextBlurCommitRef = useRef(false);
  const pendingFocusNewRowRef = useRef(false);

  const rowHeight = TABLE_ROW_HEIGHT_BY_DENSITY[rowDensity] ?? 48;
  const scrollTop = scrollState.key === resetScrollKey ? scrollState.top : 0;
  const scrollLeft = scrollState.key === resetScrollKey ? scrollState.left : 0;
  const setScrollTop = useCallback(
    (top: number) =>
      setScrollState((prev) => ({
        key: resetScrollKey,
        top,
        left: prev.key === resetScrollKey ? prev.left : 0,
      })),
    [resetScrollKey],
  );
  const handleContainerScroll = useCallback(
    (e: React.UIEvent<HTMLDivElement>) => {
      const target = e.currentTarget;
      pendingScrollRef.current = { top: target.scrollTop, left: target.scrollLeft };
      if (rowContextMenu) setRowContextMenu(null);
      if (scrollRafRef.current === null) {
        scrollRafRef.current = window.requestAnimationFrame(() => {
          scrollRafRef.current = null;
          const next = pendingScrollRef.current;
          if (!next) return;
          setScrollState((prev) => {
            if (prev.key === resetScrollKey && prev.top === next.top && prev.left === next.left) {
              return prev;
            }
            return { key: resetScrollKey, top: next.top, left: next.left };
          });
        });
      }
    },
    [resetScrollKey, rowContextMenu],
  );

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!rowContextMenu) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setRowContextMenu(null);
    };
    const onPointerDown = () => setRowContextMenu(null);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerdown", onPointerDown);
    };
  }, [rowContextMenu]);
  const editingCell = editingState.key === resetScrollKey ? editingState.cell : null;
  const setEditingCell = (
    next: EditingCellState | null | ((prev: EditingCellState | null) => EditingCellState | null),
  ) =>
    setEditingState((prev) => {
      const current = prev.key === resetScrollKey ? prev.cell : null;
      return {
        key: resetScrollKey,
        cell: typeof next === "function" ? next(current) : next,
      };
    });

  useEffect(() => {
    const el = containerRef.current;
    if (el) {
      el.scrollTop = 0;
    }
  }, [resetScrollKey]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const updateSize = () => {
      setViewportHeight(el.clientHeight || 520);
      setViewportWidth(el.clientWidth || 1280);
    };
    updateSize();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(updateSize);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return undefined;
  }, []);

  const getColWidth = useCallback(
    (field: TableField) =>
      liveWidths[field.field_key] ?? columnWidths[field.field_key] ?? getDefaultColumnWidth(field),
    [columnWidths, liveWidths],
  );

  const totalTableWidth = useMemo(() => {
    const dataCols = fields.reduce((acc, f) => acc + getColWidth(f), 0);
    return INDEX_COL_WIDTH + dataCols + (onQuickCreateField ? ADD_COL_WIDTH : 0);
  }, [fields, getColWidth, onQuickCreateField]);

  // Column virtualization for wide tables (>14 columns) keeps DOM bounded while preserving sticky col 0.
  const columnWindow = useMemo(() => {
    if (fields.length <= COL_VIRTUAL_THRESHOLD) {
      return {
        frozenCols: freezePrimary && fields.length > 0 ? [{ field: fields[0], colIdx: 0 }] : [],
        scrollableCols: fields
          .slice(freezePrimary && fields.length > 0 ? 1 : 0)
          .map((field, i) => ({
            field,
            colIdx: freezePrimary && fields.length > 0 ? i + 1 : i,
          })),
        leftSpacerWidth: 0,
        rightSpacerWidth: 0,
      };
    }

    const startOffset = freezePrimary ? 1 : 0;
    const frozenCols = freezePrimary ? [{ field: fields[0], colIdx: 0 }] : [];
    const frozenWidth = freezePrimary ? getColWidth(fields[0]) : 0;
    const visibleStartX = Math.max(0, scrollLeft);
    const visibleEndX =
      visibleStartX + Math.max(320, viewportWidth - INDEX_COL_WIDTH - frozenWidth);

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

    const scrollableCols: Array<{ field: TableField; colIdx: number }> = [];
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
  }, [fields, freezePrimary, getColWidth, scrollLeft, viewportWidth]);

  const renderedColumns = useMemo(
    () => [...columnWindow.frozenCols, ...columnWindow.scrollableCols],
    [columnWindow],
  );

  const totalVirtualHeight = records.length * rowHeight;
  const startIndex = Math.max(0, Math.floor(scrollTop / rowHeight) - VIRTUAL_OVERSCAN);
  const visibleCount = Math.ceil(viewportHeight / rowHeight) + VIRTUAL_OVERSCAN * 2;
  const endIndex = Math.min(records.length, startIndex + visibleCount);
  const visibleRows = records.slice(startIndex, endIndex);
  const topSpacerHeight = startIndex * rowHeight;
  const bottomSpacerHeight = Math.max(0, (records.length - endIndex) * rowHeight);

  const allSelected = records.length > 0 && records.every((r) => selectedRowIds.has(r.id));

  const normalizedRange = useMemo(
    () => (selectionRange ? normalizeGridSelection(selectionRange) : null),
    [selectionRange],
  );

  const isCellInSelection = useCallback(
    (rowIdx: number, colIdx: number) => {
      if (!normalizedRange) return false;
      return (
        rowIdx >= normalizedRange.minRow &&
        rowIdx <= normalizedRange.maxRow &&
        colIdx >= normalizedRange.minCol &&
        colIdx <= normalizedRange.maxCol
      );
    },
    [normalizedRange],
  );

  const focusGridCell = useCallback(
    (rowIdx: number, colIdx: number, extendSelection = false) => {
      if (records.length === 0 || fields.length === 0) return;
      const clampedRow = Math.max(0, Math.min(records.length - 1, rowIdx));
      const clampedCol = Math.max(0, Math.min(fields.length - 1, colIdx));
      setFocusedCell({ row: clampedRow, col: clampedCol });
      if (extendSelection && selectionRange) {
        setSelectionRange((prev) =>
          prev
            ? { ...prev, endRow: clampedRow, endCol: clampedCol }
            : {
                startRow: clampedRow,
                startCol: clampedCol,
                endRow: clampedRow,
                endCol: clampedCol,
              },
        );
      } else {
        setSelectionRange({
          startRow: clampedRow,
          startCol: clampedCol,
          endRow: clampedRow,
          endCol: clampedCol,
        });
      }

      const container = containerRef.current;
      if (container) {
        const headerHeight = 40;
        const footerHeight = 36;
        const rowTop = clampedRow * rowHeight;
        const rowBottom = rowTop + rowHeight;
        const visibleTop = container.scrollTop;
        const viewInner = Math.max(rowHeight, container.clientHeight - headerHeight - footerHeight);
        const visibleBottom = visibleTop + viewInner;
        if (rowTop < visibleTop) {
          container.scrollTop = rowTop;
          setScrollTop(rowTop);
        } else if (rowBottom > visibleBottom) {
          const nextTop = Math.max(0, rowBottom - viewInner);
          container.scrollTop = nextTop;
          setScrollTop(nextTop);
        }
      }

      const tryFocus = (retriesLeft: number) => {
        window.requestAnimationFrame(() => {
          const el = containerRef.current?.querySelector<HTMLElement>(
            `[data-grid-cell="${clampedRow}:${clampedCol}"]`,
          );
          if (el) {
            el.focus({ preventScroll: true });
          } else if (retriesLeft > 0) {
            tryFocus(retriesLeft - 1);
          }
        });
      };
      tryFocus(2);
    },
    [fields.length, records.length, rowHeight, selectionRange, setScrollTop],
  );

  // Focus newly added row automatically when inline "+ Add row" completes
  useEffect(() => {
    if (!pendingFocusNewRowRef.current || records.length === 0) return;
    pendingFocusNewRowRef.current = false;
    const firstEditableIdx = fields.findIndex(
      (f) => !isFormulaField(f) && f.type !== "auto_number" && f.type !== "checkbox",
    );
    const colIdx = firstEditableIdx >= 0 ? firstEditableIdx : 0;
    const targetRow = records.length - 1;
    focusGridCell(targetRow, colIdx);
  }, [fields, focusGridCell, records.length]);

  function startEditing(rowIdx: number, colIdx: number, initialDraftOverride?: string) {
    const record = records[rowIdx];
    const field = fields[colIdx];
    if (!record || !field) return;
    const isReadOnly =
      isFormulaField(field) || field.type === "auto_number" || Boolean(record.locked);
    if (isReadOnly || field.type === "checkbox") return;
    isComposingRef.current = false;
    skipNextBlurCommitRef.current = false;
    setEditingCell({
      recordId: record.id,
      fieldKey: field.field_key,
      draft:
        initialDraftOverride !== undefined
          ? initialDraftOverride
          : rawEditValue(field, getRecordFieldValue(record, field)),
    });
  }

  function moveNextAfterCommit(rowIdx: number, colIdx: number, deltaCol: number, deltaRow: number) {
    let nextRow = rowIdx + deltaRow;
    let nextCol = colIdx + deltaCol;
    if (nextCol >= fields.length) {
      nextCol = 0;
      nextRow += 1;
    } else if (nextCol < 0) {
      nextCol = Math.max(0, fields.length - 1);
      nextRow -= 1;
    }
    if (nextRow >= 0 && nextRow < records.length && nextCol >= 0 && nextCol < fields.length) {
      focusGridCell(nextRow, nextCol);
    }
  }

  // Column resize via Pointer Events (zero third-party DnD/table dependency)
  function startColumnResize(e: ReactPointerEvent<HTMLDivElement>, field: TableField) {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startWidth = getColWidth(field);
    setResizingKey(field.field_key);
    let latestWidth = startWidth;

    const onMove = (ev: PointerEvent) => {
      const next = Math.max(88, Math.min(640, Math.round(startWidth + (ev.clientX - startX))));
      latestWidth = next;
      setLiveWidths((prev) => ({ ...prev, [field.field_key]: next }));
    };

    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      setResizingKey(null);
      setLiveWidths((prev) => {
        const next = { ...prev };
        delete next[field.field_key];
        return next;
      });
      if (latestWidth !== startWidth) {
        onChangeColumnWidth?.(field.field_key, latestWidth);
      }
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }

  function autoFitColumn(field: TableField) {
    let maxChars = field.name.length + 4;
    for (const rec of visibleRows) {
      const text = formatCellValue(field, getRecordFieldValue(rec, field), rec, locale);
      if (text.length > maxChars) maxChars = text.length;
    }
    const fitted = Math.max(108, Math.min(420, Math.round(maxChars * 8.5 + 40)));
    onChangeColumnWidth?.(field.field_key, fitted);
  }

  // Copy & Paste handlers on grid container when NOT inside an active text input
  function handleGridCopy(e: React.ClipboardEvent<HTMLDivElement>) {
    if (editingCell) return;
    const activeEl = document.activeElement;
    if (
      activeEl instanceof HTMLInputElement ||
      activeEl instanceof HTMLTextAreaElement ||
      (activeEl instanceof HTMLElement && activeEl.isContentEditable)
    ) {
      return;
    }
    const range =
      normalizedRange ??
      (focusedCell
        ? {
            minRow: focusedCell.row,
            maxRow: focusedCell.row,
            minCol: focusedCell.col,
            maxCol: focusedCell.col,
          }
        : null);
    if (!range) return;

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
    if (count === 0) return;
    e.preventDefault();
    const tsv = serializeCellsToTsv(matrix);
    e.clipboardData.setData("text/plain", tsv);
    toneToast.success(td("tables.ext.copiedSelection", { cells: count }));
  }

  function handleGridPaste(e: React.ClipboardEvent<HTMLDivElement>) {
    if (editingCell || !focusedCell || !onPasteMatrix) return;
    const activeEl = document.activeElement;
    if (
      activeEl instanceof HTMLInputElement ||
      activeEl instanceof HTMLTextAreaElement ||
      (activeEl instanceof HTMLElement && activeEl.isContentEditable)
    ) {
      return;
    }
    const raw = e.clipboardData.getData("text/plain");
    if (!raw) return;
    const matrix = parseSpreadsheetClipboard(raw);
    if (matrix.length === 0) return;
    e.preventDefault();
    const startRow = normalizedRange ? normalizedRange.minRow : focusedCell.row;
    const startCol = normalizedRange ? normalizedRange.minCol : focusedCell.col;
    void onPasteMatrix(startRow, startCol, matrix);
  }

  // Column summaries (prefer server full-table summary, fallback to local computation)
  const effectiveSummaries = useMemo(() => {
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
  }, [fields, records, serverColumnSummaries]);

  function formatSummaryDisplay(
    field: TableField,
    fn: ColumnSummaryFn,
    summary?: TableColumnSummary,
  ): { prefix: string; value: string } | null {
    if (fn === "none" || !summary) return null;
    if (fn === "count") {
      return {
        prefix: td("tables.ext.summaryCount"),
        value: new Intl.NumberFormat(locale).format(summary.count),
      };
    }
    if (fn === "non_empty") {
      return {
        prefix: td("tables.ext.summaryNonEmpty"),
        value: new Intl.NumberFormat(locale).format(summary.non_empty_count),
      };
    }
    if (fn === "empty") {
      return {
        prefix: td("tables.ext.summaryEmpty"),
        value: new Intl.NumberFormat(locale).format(summary.empty_count),
      };
    }
    if (fn === "percent_filled") {
      return {
        prefix: td("tables.ext.summaryFilledPct"),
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
      fn === "sum"
        ? td("tables.ext.summarySum")
        : fn === "avg"
          ? td("tables.ext.summaryAvg")
          : fn === "min"
            ? td("tables.ext.summaryMin")
            : td("tables.ext.summaryMax");

    if (typeof rawNum !== "number" || !Number.isFinite(rawNum)) {
      return { prefix, value: "—" };
    }
    if (field.type === "currency" || typeof field.options?.currency === "string") {
      const cur = resolveFieldCurrencyCode(field, records[0]);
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

  const isServerSummaryScope =
    Boolean(serverColumnSummaries) && (totalRecords ?? records.length) > records.length;

  async function handleInlineQuickAddRow() {
    if (addingRow) return;
    setAddingRow(true);
    pendingFocusNewRowRef.current = true;
    try {
      await onQuickAddRow();
    } finally {
      setAddingRow(false);
    }
  }

  const totalColSpan =
    1 +
    columnWindow.frozenCols.length +
    (columnWindow.leftSpacerWidth > 0 ? 1 : 0) +
    columnWindow.scrollableCols.length +
    (columnWindow.rightSpacerWidth > 0 ? 1 : 0) +
    (onQuickCreateField ? 1 : 0);

  return (
    <div
      ref={containerRef}
      onScroll={handleContainerScroll}
      onCopy={handleGridCopy}
      onPaste={handleGridPaste}
      className={toneCn(
        "tone-scrollbar relative min-h-[320px] max-h-[calc(100dvh-260px)] min-w-0 max-w-full overflow-x-auto overflow-y-auto",
        resizingKey && "select-none",
      )}
    >
      <ToneTable
        bordered={false}
        density={rowDensity}
        stickyHeader
        wrapperClassName="overflow-visible"
        style={{ width: `${totalTableWidth}px`, tableLayout: "fixed" }}
        className="text-[length:var(--tone-text-sm)]"
      >
        <colgroup>
          <col style={{ width: `${INDEX_COL_WIDTH}px` }} />
          {columnWindow.frozenCols.map(({ field }) => (
            <col key={field.id} style={{ width: `${getColWidth(field)}px` }} />
          ))}
          {columnWindow.leftSpacerWidth > 0 && (
            <col style={{ width: `${columnWindow.leftSpacerWidth}px` }} />
          )}
          {columnWindow.scrollableCols.map(({ field }) => (
            <col key={field.id} style={{ width: `${getColWidth(field)}px` }} />
          ))}
          {columnWindow.rightSpacerWidth > 0 && (
            <col style={{ width: `${columnWindow.rightSpacerWidth}px` }} />
          )}
          {onQuickCreateField && <col style={{ width: `${ADD_COL_WIDTH}px` }} />}
        </colgroup>

        <ToneTableHeader className="z-30">
          <ToneTableRow className="hover:bg-transparent">
            <ToneTableHead className="sticky left-0 z-30 w-[80px] min-w-[80px] max-w-[80px] border-r border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2.5 py-2 font-sans text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
              <div className="flex items-center gap-2">
                <ToneCheckbox
                  size="sm"
                  checked={allSelected}
                  onCheckedChange={onToggleSelectAll}
                  aria-label={td("tables.ext.selectAllRows")}
                />
                <span className="ml-auto">#</span>
              </div>
            </ToneTableHead>

            {renderedColumns.map(({ field, colIdx }, renderIdx) => {
              const insertLeftSpacer =
                columnWindow.leftSpacerWidth > 0 && renderIdx === columnWindow.frozenCols.length;
              const isFx = isFormulaField(field);
              const expr = getFormulaExpr(field);
              const isSorted = sortState?.fieldKey === field.field_key;
              const sortDir = isSorted ? sortState.dir : null;
              const isFrozenCol = freezePrimary && colIdx === 0;
              const isRightAligned = isNumericFieldType(field);

              const menuItems: ToneDropdownMenuItem[] = [
                {
                  id: "sort-asc",
                  label: td("tables.ext.sortAsc"),
                  icon: (
                    <ArrowUp
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  ),
                  onSelect: () => onChangeSort({ fieldKey: field.field_key, dir: "asc" }),
                },
                {
                  id: "sort-desc",
                  label: td("tables.ext.sortDesc"),
                  icon: (
                    <ArrowDown
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  ),
                  onSelect: () => onChangeSort({ fieldKey: field.field_key, dir: "desc" }),
                },
                ...(isSorted
                  ? [
                      {
                        id: "sort-clear",
                        label: td("tables.ext.clearSort"),
                        onSelect: () => onChangeSort(null),
                      },
                    ]
                  : []),
                { type: "separator" },
                {
                  id: "edit-field",
                  label: td("tables.ext.editField"),
                  icon: (
                    <Pencil
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  ),
                  onSelect: () => onEditField(field),
                },
                ...(onHideField && fields.length > 1
                  ? [
                      {
                        id: "hide-field",
                        label: td("tables.ext.hideField"),
                        icon: (
                          <EyeOff
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        ),
                        onSelect: () => onHideField(field.field_key),
                      },
                    ]
                  : []),
                {
                  id: "delete-field",
                  label: td("tables.ext.deleteField"),
                  destructive: true,
                  icon: (
                    <Trash2
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  ),
                  onSelect: () => onDeleteField(field),
                },
              ];

              return (
                <Fragment key={field.id}>
                  {insertLeftSpacer && (
                    <ToneTableHead
                      aria-hidden="true"
                      className="border-r-0 bg-[var(--tone-bg-subtle)] p-0"
                    />
                  )}
                  <ToneTableHead
                    className={toneCn(
                      "relative whitespace-nowrap border-r border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-2.5 py-2 font-medium text-[var(--tone-ink)]",
                      isFrozenCol &&
                        "md:sticky md:left-[80px] md:z-30 md:border-r-[var(--tone-border)] md:shadow-[2px_0_6px_-3px_rgba(0,0,0,0.12)]",
                    )}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <ToneButton
                        variant="ghost"
                        size="xs"
                        title={field.name}
                        onClick={() => {
                          if (!isSorted) onChangeSort({ fieldKey: field.field_key, dir: "asc" });
                          else if (sortDir === "asc")
                            onChangeSort({ fieldKey: field.field_key, dir: "desc" });
                          else onChangeSort(null);
                        }}
                        className={toneCn(
                          "h-auto min-w-0 flex-1 gap-1.5 px-1 py-0.5 font-medium text-[var(--tone-ink)]",
                          isRightAligned ? "justify-end text-right" : "justify-start text-left",
                        )}
                      >
                        <span className="truncate">{field.name}</span>
                        {sortDir === "asc" && (
                          <ArrowUp
                            className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink)]"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        )}
                        {sortDir === "desc" && (
                          <ArrowDown
                            className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink)]"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        )}
                        {isFx && (
                          <ToneTooltip content={expr ? `FX: ${expr}` : t("tables.formulaTooltip")}>
                            <span className="inline-flex items-center text-[var(--tone-ink-muted)]">
                              <FunctionSquare
                                className="h-3.5 w-3.5"
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                              />
                            </span>
                          </ToneTooltip>
                        )}
                        {field.sensitive && (
                          <ToneTooltip content={t("tables.sensitiveTooltip")}>
                            <span className="inline-flex items-center text-[var(--tone-warning-ink)]">
                              <Lock
                                className="h-3.5 w-3.5"
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                              />
                            </span>
                          </ToneTooltip>
                        )}
                      </ToneButton>

                      <ToneDropdownMenu
                        items={menuItems}
                        locale={toneLocale}
                        align="end"
                        trigger={
                          <ToneButton
                            variant="ghost"
                            size="icon-sm"
                            aria-label={td("tables.ext.columnMenu", { name: field.name })}
                            className="tone-touch-target h-6 w-6 shrink-0 text-[var(--tone-ink-muted)]"
                          >
                            <MoreHorizontal
                              className="h-3.5 w-3.5"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          </ToneButton>
                        }
                      />
                    </div>

                    {/* Pointer-capture column resize handle */}
                    {onChangeColumnWidth && (
                      <div
                        role="separator"
                        aria-orientation="vertical"
                        aria-label={td("tables.ext.resizeColumn", { name: field.name })}
                        onPointerDown={(e) => startColumnResize(e, field)}
                        onDoubleClick={(e) => {
                          e.stopPropagation();
                          autoFitColumn(field);
                        }}
                        className={toneCn(
                          "group/resize absolute top-0 right-0 z-10 h-full w-2 cursor-col-resize",
                          resizingKey === field.field_key && "bg-[var(--tone-accent-soft)]",
                        )}
                      >
                        <span
                          className={toneCn(
                            "pointer-events-none absolute top-1.5 right-0 bottom-1.5 w-0.5 rounded-full bg-transparent group-hover/resize:bg-[var(--tone-border-strong)]",
                            resizingKey === field.field_key && "bg-[var(--tone-ink)]",
                          )}
                        />
                      </div>
                    )}
                  </ToneTableHead>
                </Fragment>
              );
            })}

            {columnWindow.rightSpacerWidth > 0 && (
              <ToneTableHead
                aria-hidden="true"
                className="border-r-0 bg-[var(--tone-bg-subtle)] p-0"
              />
            )}

            {onQuickCreateField && (
              <ToneTableHead className="bg-[var(--tone-bg-subtle)] p-0">
                <div className="h-9 w-full">
                  <QuickAddFieldPopover
                    onQuickCreateField={onQuickCreateField}
                    onOpenAdvancedModal={() => onOpenAdvancedAddField?.()}
                  />
                </div>
              </ToneTableHead>
            )}
          </ToneTableRow>
        </ToneTableHeader>

        <ToneTableBody>
          {topSpacerHeight > 0 && (
            <tr aria-hidden="true">
              <td colSpan={totalColSpan} style={{ height: `${topSpacerHeight}px`, padding: 0 }} />
            </tr>
          )}

          {visibleRows.map((record, visIdx) => {
            const rowIdx = startIndex + visIdx;
            const isCalculating = record.recalc_status === "calculating";
            const rowLevel = getRowAnomalyLevel(record, fields);
            const isSelected = selectedRowIds.has(record.id);

            return (
              <MemoizedGridRowWrapper
                key={record.id}
                recordId={record.id}
                isSelected={isSelected}
                rowHeight={rowHeight}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setRowContextMenu({ x: e.clientX, y: e.clientY, record });
                }}
              >
                {/* Opaque sticky index column (fixes P0 horizontal scroll bleed-through bug) */}
                <ToneTableCell
                  className={toneCn(
                    "tone-tabular sticky left-0 z-20 w-[80px] min-w-[80px] max-w-[80px] border-r border-[var(--tone-border)] px-2.5 py-1 font-sans text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]",
                    isSelected
                      ? "bg-[var(--tone-bg-selected)]"
                      : "bg-[var(--tone-bg-surface)] group-hover/row:bg-[var(--tone-bg-hover)]",
                    rowLevel === "critical" && "border-l-2 border-l-[var(--tone-danger-solid)]",
                    rowLevel === "warning" && "border-l-2 border-l-[var(--tone-warning-solid)]",
                  )}
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <ToneCheckbox
                      size="sm"
                      checked={isSelected}
                      onCheckedChange={(checked) => onToggleSelectRow(record.id, checked)}
                      aria-label={td("tables.ext.selectRow", { num: record.auto_number })}
                    />
                    <ToneButton
                      variant="ghost"
                      size="xs"
                      onClick={() => onOpenRecordDetail(record)}
                      title={td("tables.ext.openDetails")}
                      aria-label={`${td("tables.ext.openDetails")} #${record.auto_number}`}
                      className="tone-touch-target h-auto gap-1 px-1 py-0.5 font-normal text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                    >
                      {rowLevel !== "none" && (
                        <ToneStatusIcon
                          tone={rowLevel === "critical" ? "destructive" : "warning"}
                          size={12}
                        />
                      )}
                      {record.locked && (
                        <Lock size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                      )}
                      <span>{record.auto_number}</span>
                    </ToneButton>
                  </div>
                </ToneTableCell>

                {renderedColumns.map(({ field, colIdx }, renderIdx) => {
                  const insertLeftSpacer =
                    columnWindow.leftSpacerWidth > 0 &&
                    renderIdx === columnWindow.frozenCols.length;
                  const value = getRecordFieldValue(record, field);
                  const isFx = isFormulaField(field);
                  const isReadOnly = isFx || field.type === "auto_number" || Boolean(record.locked);
                  const cellId = `${record.id}:${field.field_key}`;
                  const isEditing =
                    editingCell?.recordId === record.id &&
                    editingCell?.fieldKey === field.field_key;
                  const isSaving = savingCellKey === cellId;
                  const isFocused = focusedCell?.row === rowIdx && focusedCell?.col === colIdx;
                  const inSelection = isCellInSelection(rowIdx, colIdx);
                  const isFrozenCol = freezePrimary && colIdx === 0;
                  const source = normalizeCellSource(record.cell_sources?.[field.field_key]);
                  const sourceFriendlyName = extractFriendlySourceName(source, locale);
                  const hasSource = hasSourceAnchor(source);
                  const anomalyInfo = classifyCellAnomaly(field, value, source, locale);
                  const anomaly = anomalyInfo.isAnomaly;
                  const isCritical = anomalyInfo.level === "critical";
                  const isWarning = anomalyInfo.level === "warning";
                  const displayValue = formatCellValue(field, value, record, locale);
                  const isNumericField = isNumericFieldType(field);

                  return (
                    <Fragment key={field.id}>
                      {insertLeftSpacer && (
                        <ToneTableCell className="border-r-0 p-0" aria-hidden="true" />
                      )}
                      <ToneTableCell
                        className={toneCn(
                          "relative overflow-hidden border-r border-[var(--tone-border-subtle)] px-2 py-1",
                          isFx && !isSelected && "bg-[var(--tone-bg-subtle)]/40",
                          isFrozenCol &&
                            "md:sticky md:left-[80px] md:z-20 md:border-r-[var(--tone-border)] md:shadow-[2px_0_6px_-3px_rgba(0,0,0,0.12)]",
                          isFrozenCol &&
                            (isSelected
                              ? "md:bg-[var(--tone-bg-selected)]"
                              : "md:bg-[var(--tone-bg-surface)] md:group-hover/row:bg-[var(--tone-bg-hover)]"),
                          inSelection && !isFocused && "bg-[var(--tone-bg-selected)]/45",
                          isFocused && "ring-2 ring-inset ring-[var(--tone-ink)]",
                        )}
                      >
                        {isEditing && (isSingleSelectField(field) || isMultiSelectField(field)) ? (
                          <InlineSelectCellPopover
                            field={field}
                            mode={isMultiSelectField(field) ? "multi" : "single"}
                            value={value}
                            open
                            onOpenChange={(isOpen) => {
                              if (!isOpen) {
                                setEditingCell(null);
                                focusGridCell(rowIdx, colIdx);
                              }
                            }}
                            onCommitSingle={(nextVal) => {
                              setEditingCell(null);
                              void onCommitCell(record, field, nextVal);
                              focusGridCell(rowIdx, colIdx);
                            }}
                            onCommitMulti={(nextVals) => {
                              if (onCommitMultiSelect) {
                                void onCommitMultiSelect(record, field, nextVals);
                              } else {
                                void onCommitCell(record, field, nextVals.join(", "));
                              }
                            }}
                            trigger={
                              <div className="flex min-h-[28px] w-full items-center px-1">
                                <TableCellDisplay
                                  field={field}
                                  value={value}
                                  record={record}
                                  locale={locale}
                                  isCritical={isCritical}
                                  isWarning={isWarning}
                                  compact={rowDensity === "compact"}
                                  relationLabels={relationLabels}
                                />
                              </div>
                            }
                          />
                        ) : isEditing ? (
                          <ToneInput
                            size="sm"
                            autoFocus
                            type={
                              field.type === "date"
                                ? "date"
                                : field.type === "datetime"
                                  ? "datetime-local"
                                  : "text"
                            }
                            inputMode={isNumericField ? "decimal" : undefined}
                            className={toneCn(
                              "h-7 px-1.5",
                              isNumericField && "tone-tabular text-right",
                            )}
                            value={editingCell.draft}
                            onCompositionStart={() => {
                              isComposingRef.current = true;
                            }}
                            onCompositionEnd={(e) => {
                              isComposingRef.current = false;
                              lastCompositionEndAtRef.current = Date.now();
                              const committed = e.currentTarget.value;
                              setEditingCell((prev) =>
                                prev ? { ...prev, draft: committed } : prev,
                              );
                            }}
                            onChange={(e) =>
                              setEditingCell({ ...editingCell, draft: e.target.value })
                            }
                            onBlur={(e) => {
                              if (skipNextBlurCommitRef.current) {
                                skipNextBlurCommitRef.current = false;
                                return;
                              }
                              const val = e.currentTarget.value;
                              isComposingRef.current = false;
                              setEditingCell(null);
                              void onCommitCell(record, field, val);
                            }}
                            onKeyDown={(e) => {
                              if (
                                e.key === "Tab" &&
                                !isComposingRef.current &&
                                !e.nativeEvent.isComposing &&
                                e.keyCode !== 229
                              ) {
                                e.preventDefault();
                                skipNextBlurCommitRef.current = true;
                                const val = e.currentTarget.value;
                                setEditingCell(null);
                                void onCommitCell(record, field, val);
                                moveNextAfterCommit(rowIdx, colIdx, e.shiftKey ? -1 : 1, 0);
                                return;
                              }
                              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                              const action = resolveInlineEditKeyAction(
                                e,
                                isComposingRef.current,
                                lastCompositionEndAtRef.current,
                              );
                              if (action === "commit") {
                                e.preventDefault();
                                skipNextBlurCommitRef.current = true;
                                const val = e.currentTarget.value;
                                setEditingCell(null);
                                void onCommitCell(record, field, val);
                                moveNextAfterCommit(rowIdx, colIdx, 0, 1);
                              } else if (action === "cancel") {
                                e.preventDefault();
                                skipNextBlurCommitRef.current = true;
                                isComposingRef.current = false;
                                setEditingCell(null);
                                focusGridCell(rowIdx, colIdx);
                              }
                            }}
                          />
                        ) : field.type === "checkbox" ? (
                          <div
                            data-grid-cell={`${rowIdx}:${colIdx}`}
                            tabIndex={0}
                            onClick={(e) => {
                              focusGridCell(rowIdx, colIdx, e.shiftKey);
                            }}
                            onFocus={() => setFocusedCell({ row: rowIdx, col: colIdx })}
                            onKeyDown={(e) => {
                              if (e.key === "ArrowRight") {
                                e.preventDefault();
                                focusGridCell(rowIdx, colIdx + 1, e.shiftKey);
                              } else if (e.key === "ArrowLeft") {
                                e.preventDefault();
                                focusGridCell(rowIdx, colIdx - 1, e.shiftKey);
                              } else if (e.key === "ArrowDown") {
                                e.preventDefault();
                                focusGridCell(rowIdx + 1, colIdx, e.shiftKey);
                              } else if (e.key === "ArrowUp") {
                                e.preventDefault();
                                focusGridCell(rowIdx - 1, colIdx, e.shiftKey);
                              } else if (e.key === "Tab") {
                                e.preventDefault();
                                moveNextAfterCommit(rowIdx, colIdx, e.shiftKey ? -1 : 1, 0);
                              } else if (
                                (e.key === " " || e.key === "Enter") &&
                                e.target === e.currentTarget &&
                                !isReadOnly &&
                                !isSaving
                              ) {
                                e.preventDefault();
                                void onToggleCheckbox(record, field, !value);
                              }
                            }}
                            className="tone-focus flex items-center justify-center rounded-[var(--tone-radius-sm)] px-1 py-0.5"
                          >
                            <ToneSwitch
                              checked={Boolean(value)}
                              disabled={isReadOnly || isSaving}
                              onCheckedChange={(checked) =>
                                void onToggleCheckbox(record, field, checked)
                              }
                              aria-label={field.name}
                            />
                          </div>
                        ) : (
                          <div className="flex min-w-0 items-center justify-between gap-1">
                            <div
                              role="gridcell"
                              tabIndex={0}
                              data-grid-cell={`${rowIdx}:${colIdx}`}
                              onFocus={() => setFocusedCell({ row: rowIdx, col: colIdx })}
                              onClick={(e) => {
                                if (e.shiftKey) {
                                  focusGridCell(rowIdx, colIdx, true);
                                  return;
                                }
                                if (isFocused && !isReadOnly) {
                                  startEditing(rowIdx, colIdx);
                                } else {
                                  focusGridCell(rowIdx, colIdx, false);
                                }
                              }}
                              onDoubleClick={() => {
                                if (!isReadOnly) startEditing(rowIdx, colIdx);
                              }}
                              onKeyDown={(e) => {
                                if (e.key === "ArrowRight") {
                                  e.preventDefault();
                                  focusGridCell(rowIdx, colIdx + 1, e.shiftKey);
                                } else if (e.key === "ArrowLeft") {
                                  e.preventDefault();
                                  focusGridCell(rowIdx, colIdx - 1, e.shiftKey);
                                } else if (e.key === "ArrowDown") {
                                  e.preventDefault();
                                  focusGridCell(rowIdx + 1, colIdx, e.shiftKey);
                                } else if (e.key === "ArrowUp") {
                                  e.preventDefault();
                                  focusGridCell(rowIdx - 1, colIdx, e.shiftKey);
                                } else if (e.key === "Tab") {
                                  e.preventDefault();
                                  moveNextAfterCommit(rowIdx, colIdx, e.shiftKey ? -1 : 1, 0);
                                } else if ((e.key === "Enter" || e.key === "F2") && !isReadOnly) {
                                  e.preventDefault();
                                  startEditing(rowIdx, colIdx);
                                } else if (
                                  e.key === " " &&
                                  !isReadOnly &&
                                  (isSingleSelectField(field) || isMultiSelectField(field))
                                ) {
                                  e.preventDefault();
                                  startEditing(rowIdx, colIdx);
                                } else if (
                                  (e.key === "Delete" || e.key === "Backspace") &&
                                  !isReadOnly
                                ) {
                                  e.preventDefault();
                                  if (
                                    selectionRange &&
                                    (selectionRange.startRow !== selectionRange.endRow ||
                                      selectionRange.startCol !== selectionRange.endCol) &&
                                    onClearRange
                                  ) {
                                    void onClearRange(selectionRange);
                                  } else if (isMultiSelectField(field) && onCommitMultiSelect) {
                                    void onCommitMultiSelect(record, field, []);
                                  } else {
                                    void onCommitCell(record, field, "");
                                  }
                                } else if (
                                  !isReadOnly &&
                                  !e.metaKey &&
                                  !e.ctrlKey &&
                                  !e.altKey &&
                                  !isSingleSelectField(field) &&
                                  !isMultiSelectField(field) &&
                                  field.type !== "date" &&
                                  field.type !== "datetime"
                                ) {
                                  // Type-to-edit (Excel / Airtable feel, CJK IME safe)
                                  if (e.key === "Process" || e.keyCode === 229) {
                                    startEditing(rowIdx, colIdx, "");
                                  } else if (e.key.length === 1) {
                                    e.preventDefault();
                                    startEditing(rowIdx, colIdx, e.key);
                                  }
                                }
                              }}
                              aria-label={`${field.name}: ${displayValue}`}
                              className={toneCn(
                                "tone-focus flex min-h-[28px] min-w-0 flex-1 items-center rounded-[var(--tone-radius-sm)] px-1 py-0.5 outline-none",
                                !isReadOnly ? "cursor-cell" : "cursor-default",
                                isNumericField && "justify-end text-right",
                              )}
                            >
                              {isFx && isCalculating ? (
                                <ToneBadge tone="info">{t("tables.calculating")}</ToneBadge>
                              ) : isSaving ? (
                                <ToneSpinner size="xs" />
                              ) : (
                                <TableCellDisplay
                                  field={field}
                                  value={value}
                                  record={record}
                                  locale={locale}
                                  isCritical={isCritical}
                                  isWarning={isWarning}
                                  compact={rowDensity === "compact"}
                                  wrapLines={rowDensity === "spacious"}
                                  relationLabels={relationLabels}
                                />
                              )}
                            </div>

                            {(hasSource || anomaly) && (
                              <ToneTooltip
                                content={
                                  hasSource
                                    ? `${t("tables.openBboxPreview")}: ${sourceFriendlyName}${source?.page ? ` (p.${source.page})` : ""}`
                                    : anomalyInfo.reason || t("tables.exceptionFlag")
                                }
                              >
                                <ToneButton
                                  type="button"
                                  variant="ghost"
                                  size="xs"
                                  aria-label={
                                    hasSource
                                      ? `${field.name}: ${sourceFriendlyName}`
                                      : `${field.name}: ${anomalyInfo.reason || t("tables.exceptionFlag")}`
                                  }
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    if (hasSource && source) {
                                      onOpenSourceInspector({
                                        rowLabel: `#${record.auto_number}`,
                                        fieldName: field.name,
                                        displayValue,
                                        source,
                                        anomalyLevel: anomalyInfo.level,
                                        anomalyReason: anomalyInfo.reason,
                                      });
                                    } else {
                                      onOpenDiffSheetForException();
                                    }
                                  }}
                                  className={toneCn(
                                    "tone-tabular h-6 shrink-0 gap-1 px-1 font-sans text-[length:var(--tone-text-xs)]",
                                    isCritical
                                      ? "text-[var(--tone-danger-ink)]"
                                      : isWarning
                                        ? "text-[var(--tone-warning-ink)]"
                                        : "text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]",
                                  )}
                                >
                                  {anomaly ? (
                                    <AlertTriangle
                                      size={12}
                                      strokeWidth={TONE_ICON_STROKE}
                                      absoluteStrokeWidth
                                    />
                                  ) : source?.bbox && source.bbox.length >= 4 ? (
                                    <LocateFixed
                                      size={12}
                                      strokeWidth={TONE_ICON_STROKE}
                                      absoluteStrokeWidth
                                    />
                                  ) : (
                                    <ExternalLink
                                      size={12}
                                      strokeWidth={TONE_ICON_STROKE}
                                      absoluteStrokeWidth
                                    />
                                  )}
                                  <span>
                                    {typeof source?.confidence === "number"
                                      ? `${Math.round(source.confidence * 100)}%`
                                      : source?.page
                                        ? `p.${source.page}`
                                        : t("tables.sourceBadge")}
                                  </span>
                                </ToneButton>
                              </ToneTooltip>
                            )}
                          </div>
                        )}
                      </ToneTableCell>
                    </Fragment>
                  );
                })}

                {columnWindow.rightSpacerWidth > 0 && (
                  <ToneTableCell className="border-r-0 p-0" aria-hidden="true" />
                )}

                {onQuickCreateField && (
                  <ToneTableCell className="border-r-0 p-0" aria-hidden="true" />
                )}
              </MemoizedGridRowWrapper>
            );
          })}

          {bottomSpacerHeight > 0 && (
            <tr aria-hidden="true">
              <td
                colSpan={totalColSpan}
                style={{ height: `${bottomSpacerHeight}px`, padding: 0 }}
              />
            </tr>
          )}

          {/* In-canvas "+ Add row" ghost row (Airtable / Feishu feel) */}
          {records.length > 0 && (
            <ToneTableRow className="hover:bg-[var(--tone-bg-hover)]/70">
              <ToneTableCell colSpan={totalColSpan} className="p-0">
                <ToneButton
                  variant="ghost"
                  size="sm"
                  loading={addingRow}
                  onClick={() => void handleInlineQuickAddRow()}
                  className="sticky left-0 h-9 w-full justify-start gap-2 rounded-none px-3 text-left text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                >
                  {!addingRow && (
                    <Plus
                      className="h-3.5 w-3.5 shrink-0"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  )}
                  <span>{td("tables.ext.quickAddRow")}</span>
                </ToneButton>
              </ToneTableCell>
            </ToneTableRow>
          )}
        </ToneTableBody>

        {/* Sticky Live Column Summary Footer */}
        {records.length > 0 && (
          <ToneTableFooter className="sticky bottom-0 z-20 shadow-[inset_0_1px_0_var(--tone-border)]">
            <ToneTableRow className="hover:bg-transparent">
              <ToneTableCell className="sticky left-0 z-30 w-[80px] min-w-[80px] max-w-[80px] border-r border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2.5 py-1.5 text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink-muted)]">
                <span className="inline-flex items-center gap-1">
                  <Calculator
                    className="h-3 w-3 shrink-0"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  <span className="truncate">
                    {isServerSummaryScope
                      ? td("tables.ext.summaryScopeAll")
                      : td("tables.ext.summaryScopePage")}
                  </span>
                </span>
              </ToneTableCell>

              {renderedColumns.map(({ field, colIdx }, renderIdx) => {
                const insertLeftSpacer =
                  columnWindow.leftSpacerWidth > 0 && renderIdx === columnWindow.frozenCols.length;
                const isFrozenCol = freezePrimary && colIdx === 0;
                const activeFn = summaries[field.field_key] ?? getDefaultSummaryFn(field, colIdx);
                const summaryData = effectiveSummaries.get(field.field_key);
                const formatted = formatSummaryDisplay(field, activeFn, summaryData);
                const numericCapable = isNumericSummaryCapable(field);

                const summaryMenuItems: ToneDropdownMenuItem[] = [
                  {
                    id: "sum-none",
                    label: td("tables.ext.summaryNone"),
                    onSelect: () => onChangeColumnSummary?.(field.field_key, "none"),
                  },
                  {
                    id: "sum-count",
                    label: td("tables.ext.summaryCount"),
                    onSelect: () => onChangeColumnSummary?.(field.field_key, "count"),
                  },
                  {
                    id: "sum-non-empty",
                    label: td("tables.ext.summaryNonEmpty"),
                    onSelect: () => onChangeColumnSummary?.(field.field_key, "non_empty"),
                  },
                  {
                    id: "sum-empty",
                    label: td("tables.ext.summaryEmpty"),
                    onSelect: () => onChangeColumnSummary?.(field.field_key, "empty"),
                  },
                  {
                    id: "sum-filled-pct",
                    label: td("tables.ext.summaryFilledPct"),
                    onSelect: () => onChangeColumnSummary?.(field.field_key, "percent_filled"),
                  },
                  ...(numericCapable
                    ? [
                        { type: "separator" as const },
                        {
                          id: "sum-sum",
                          label: td("tables.ext.summarySum"),
                          onSelect: () => onChangeColumnSummary?.(field.field_key, "sum"),
                        },
                        {
                          id: "sum-avg",
                          label: td("tables.ext.summaryAvg"),
                          onSelect: () => onChangeColumnSummary?.(field.field_key, "avg"),
                        },
                        {
                          id: "sum-min",
                          label: td("tables.ext.summaryMin"),
                          onSelect: () => onChangeColumnSummary?.(field.field_key, "min"),
                        },
                        {
                          id: "sum-max",
                          label: td("tables.ext.summaryMax"),
                          onSelect: () => onChangeColumnSummary?.(field.field_key, "max"),
                        },
                      ]
                    : []),
                ];

                return (
                  <Fragment key={field.id}>
                    {insertLeftSpacer && (
                      <ToneTableCell
                        aria-hidden="true"
                        className="border-r-0 bg-[var(--tone-bg-subtle)] p-0"
                      />
                    )}
                    <ToneTableCell
                      className={toneCn(
                        "border-r border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] p-0",
                        isFrozenCol &&
                          "md:sticky md:left-[80px] md:z-30 md:border-r-[var(--tone-border)] md:shadow-[2px_0_6px_-3px_rgba(0,0,0,0.12)]",
                      )}
                    >
                      <ToneDropdownMenu
                        items={summaryMenuItems}
                        locale={toneLocale}
                        align="end"
                        trigger={
                          <ToneButton
                            variant="ghost"
                            size="xs"
                            aria-label={`${field.name} ${td("tables.ext.summaryClickHint")}`}
                            className={toneCn(
                              "group/sum h-8 w-full gap-1.5 rounded-none px-2.5 text-[length:var(--tone-text-xs)] font-normal",
                              numericCapable
                                ? "justify-end text-right"
                                : "justify-between text-left",
                            )}
                          >
                            {formatted ? (
                              <>
                                <span className="shrink-0 font-normal text-[var(--tone-ink-muted)]">
                                  {formatted.prefix}
                                </span>
                                <span className="tone-tabular truncate font-medium text-[var(--tone-ink)]">
                                  {formatted.value}
                                </span>
                              </>
                            ) : (
                              <span className="invisible text-[var(--tone-ink-muted)] group-hover/sum:visible">
                                {td("tables.ext.summaryClickHint")}
                              </span>
                            )}
                          </ToneButton>
                        }
                      />
                    </ToneTableCell>
                  </Fragment>
                );
              })}

              {columnWindow.rightSpacerWidth > 0 && (
                <ToneTableCell
                  className="border-r-0 bg-[var(--tone-bg-subtle)] p-0"
                  aria-hidden="true"
                />
              )}

              {onQuickCreateField && (
                <ToneTableCell className="bg-[var(--tone-bg-subtle)] p-0" aria-hidden="true" />
              )}
            </ToneTableRow>
          </ToneTableFooter>
        )}
      </ToneTable>

      {records.length === 0 && (
        <div className="p-8">
          <ToneEmptyState
            compact
            illustration={
              hasSearchQuery || hasActiveFilters ? (
                <SearchRadarIllustration size="sm" animated />
              ) : (
                <TablesMatrixIllustration size="md" animated />
              )
            }
            title={
              hasSearchQuery || hasActiveFilters
                ? td("tables.ext.noSearchMatches")
                : anomalyFilter !== "all"
                  ? t("tables.noMatchingAnomalies")
                  : t("vault.sheetEmpty")
            }
            action={
              hasSearchQuery || hasActiveFilters ? (
                <div className="flex flex-wrap items-center justify-center gap-2">
                  {hasSearchQuery && onClearSearch && (
                    <ToneButton variant="secondary" size="sm" onClick={onClearSearch}>
                      {td("tables.ext.clearSearch")}
                    </ToneButton>
                  )}
                  {hasActiveFilters && onClearFilters && (
                    <ToneButton variant="secondary" size="sm" onClick={onClearFilters}>
                      {td("tables.ext.filterClearAll")}
                    </ToneButton>
                  )}
                  {anomalyFilter !== "all" && (
                    <ToneButton variant="ghost" size="sm" onClick={onResetAnomalyFilter}>
                      {t("tables.showAllRows")}
                    </ToneButton>
                  )}
                </div>
              ) : anomalyFilter !== "all" ? (
                <ToneButton variant="secondary" size="sm" onClick={onResetAnomalyFilter}>
                  {t("tables.showAllRows")}
                </ToneButton>
              ) : (
                <ToneButton
                  variant="secondary"
                  size="sm"
                  onClick={() => void handleInlineQuickAddRow()}
                >
                  <Plus
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("tables.newRow")}
                </ToneButton>
              )
            }
          />
        </div>
      )}

      {totalVirtualHeight > 0 && (
        <span className="sr-only">{t("tables.rowsCount", { count: records.length })}</span>
      )}

      {/* Singleton Delegated Row Context Menu (replaces ~1,000 per-cell ToneContextMenu instances) */}
      {rowContextMenu && (
        <div
          role="menu"
          aria-label={`#${rowContextMenu.record.auto_number}`}
          onPointerDown={(e) => e.stopPropagation()}
          style={{
            position: "fixed",
            left: `${Math.min(rowContextMenu.x, (typeof window !== "undefined" ? window.innerWidth : 1280) - 210)}px`,
            top: `${Math.min(rowContextMenu.y, (typeof window !== "undefined" ? window.innerHeight : 800) - 200)}px`,
          }}
          className="tone-glass-floating z-50 min-w-[180px] rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] p-1 shadow-[var(--tone-shadow-lg)]"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const target = rowContextMenu.record;
              setRowContextMenu(null);
              onOpenRecordDetail(target);
            }}
            className="tone-focus flex w-full cursor-pointer items-center gap-2 rounded-[var(--tone-radius-sm)] px-2.5 py-1.5 text-left text-[length:var(--tone-text-sm)] text-[var(--tone-ink)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)]"
          >
            <Eye
              className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            <span>{td("tables.ext.openDetails")}</span>
          </button>
          {onDuplicateRecord && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const target = rowContextMenu.record;
                setRowContextMenu(null);
                onDuplicateRecord(target);
              }}
              className="tone-focus flex w-full cursor-pointer items-center gap-2 rounded-[var(--tone-radius-sm)] px-2.5 py-1.5 text-left text-[length:var(--tone-text-sm)] text-[var(--tone-ink)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)]"
            >
              <Copy
                className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              <span>{td("tables.ext.duplicateRow")}</span>
            </button>
          )}
          {onCopyRecordRef && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const target = rowContextMenu.record;
                setRowContextMenu(null);
                onCopyRecordRef(target);
              }}
              className="tone-focus flex w-full cursor-pointer items-center gap-2 rounded-[var(--tone-radius-sm)] px-2.5 py-1.5 text-left text-[length:var(--tone-text-sm)] text-[var(--tone-ink)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)]"
            >
              <Link2
                className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              <span>{td("vault.ext.copyUri")}</span>
            </button>
          )}
          {onDeleteRecord && (
            <>
              <div className="my-1 h-px bg-[var(--tone-border-subtle)]" role="separator" />
              <button
                type="button"
                role="menuitem"
                disabled={Boolean(rowContextMenu.record.locked)}
                onClick={() => {
                  const target = rowContextMenu.record;
                  setRowContextMenu(null);
                  onDeleteRecord(target);
                }}
                className="tone-focus flex w-full cursor-pointer items-center gap-2 rounded-[var(--tone-radius-sm)] px-2.5 py-1.5 text-left text-[length:var(--tone-text-sm)] text-[var(--tone-danger-ink)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-danger-soft)] disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Trash2
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                <span>{td("tables.ext.deleteRow")}</span>
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

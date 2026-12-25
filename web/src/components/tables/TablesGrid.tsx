import { Lock, Plus } from "lucide-react";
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

import { ToneButton } from "@/components/ui/button";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { ToneStatusIcon } from "@/components/ui/icons";
import { ToneTable, ToneTableBody, ToneTableCell, ToneTableRow } from "@/components/ui/table";
import { toneToast } from "@/components/ui/toaster";
import { type TableColumnSummary } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import {
  type AnomalyFilterMode,
  type AnomalyLevel,
  type ColumnSummaryFn,
  type GridSelectionRange,
  TABLE_ROW_HEIGHT_BY_DENSITY,
  type TableRowDensity,
  getRecordFieldValue,
  getRowAnomalyLevel,
  normalizeGridSelection,
  parseSpreadsheetClipboard,
  serializeCellsToTsv,
} from "@/lib/tables-ux";
import { toneCn } from "@/lib/tone-cn";
import type { CellSource, TableField, TableFieldType, TableRecord } from "@/types";
import { formatHybridSearchScore, resolveAiSelectionTargets } from "./table-ai-fill-utils";
import { rawEditValue } from "./table-format";
import {
  ADD_COL_WIDTH,
  INDEX_COL_WIDTH,
  type TableSortState,
  buildSelectionCopyMatrix,
  clampColumnResizeWidth,
  computeAutoFitColumnWidth,
  computeColumnVirtualWindow,
  computeEffectiveColumnSummaries,
  computeRowVirtualWindow,
  computeScrollTopForRow,
  computeTotalColSpan,
  computeTotalTableWidth,
  findFirstEditableColumnIndex,
  getDefaultColumnWidth,
  isGridCellInSelection,
  isInlineTextEditableCell,
  resolveCopyRange,
  resolveNextCellAfterMove,
  resolvePasteStart,
} from "./table-grid-utils";
import { TablesAiSelectionBar } from "./TablesAiSelectionBar";
import { TablesGridCell } from "./TablesGridCell";
import {
  type DelegatedContextMenuState,
  TablesGridEmptyState,
  TablesGridRowContextMenu,
  TablesGridSummaryFooter,
} from "./TablesGridFooterAndOverlays";
import { TablesGridHeader } from "./TablesGridHeader";

export type { TableSortState } from "./table-grid-utils";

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
  aiRunningCells?: ReadonlySet<string>;
  onRunAiColumn?: (field: TableField, mode: "all" | "empty_only") => Promise<void>;
  onRunAiSelection?: (
    recordIds: string[],
    fieldKeys: string[],
    promptOverride?: string,
  ) => Promise<void>;
  onRunAiCell?: (record: TableRecord, field: TableField) => Promise<void>;
}

interface MemoizedGridRowWrapperProps {
  record: TableRecord;
  isSelected: boolean;
  rowHeight: number;
  onRowContextMenu: (e: ReactMouseEvent<HTMLTableRowElement>, record: TableRecord) => void;
  children: React.ReactNode;
}

const MemoizedGridRowWrapper = memo(function MemoizedGridRowWrapper({
  record,
  isSelected,
  rowHeight,
  onRowContextMenu,
  children,
}: MemoizedGridRowWrapperProps) {
  const handleContextMenu = useCallback(
    (e: ReactMouseEvent<HTMLTableRowElement>) => {
      onRowContextMenu(e, record);
    },
    [onRowContextMenu, record],
  );
  return (
    <ToneTableRow
      data-state={isSelected ? "selected" : undefined}
      style={{ height: `${rowHeight}px` }}
      onContextMenu={handleContextMenu}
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
  aiRunningCells,
  onRunAiColumn,
  onRunAiSelection,
  onRunAiCell,
}: TablesGridProps) {
  const { locale, t } = useI18n();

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
      setRowContextMenu((prev) => (prev ? null : prev));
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
    [resetScrollKey],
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
  const setEditingCell = useCallback(
    (
      next: EditingCellState | null | ((prev: EditingCellState | null) => EditingCellState | null),
    ) =>
      setEditingState((prev) => {
        const current = prev.key === resetScrollKey ? prev.cell : null;
        return {
          key: resetScrollKey,
          cell: typeof next === "function" ? next(current) : next,
        };
      }),
    [resetScrollKey],
  );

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

  const hasQuickAddCol = Boolean(onQuickCreateField);
  const totalTableWidth = useMemo(
    () => computeTotalTableWidth(fields, getColWidth, hasQuickAddCol),
    [fields, getColWidth, hasQuickAddCol],
  );

  const columnWindow = useMemo(
    () =>
      computeColumnVirtualWindow({
        fields,
        freezePrimary,
        getColWidth,
        scrollLeft,
        viewportWidth,
      }),
    [fields, freezePrimary, getColWidth, scrollLeft, viewportWidth],
  );

  const renderedColumns = useMemo(
    () => [...columnWindow.frozenCols, ...columnWindow.scrollableCols],
    [columnWindow],
  );

  const rowWindow = computeRowVirtualWindow(records.length, scrollTop, viewportHeight, rowHeight);
  const visibleRows = records.slice(rowWindow.startIndex, rowWindow.endIndex);
  const allSelected = records.length > 0 && records.every((r) => selectedRowIds.has(r.id));

  const normalizedRange = useMemo(
    () => (selectionRange ? normalizeGridSelection(selectionRange) : null),
    [selectionRange],
  );

  const handleRowContextMenu = useCallback(
    (e: ReactMouseEvent<HTMLTableRowElement>, record: TableRecord) => {
      e.preventDefault();
      setRowContextMenu({ x: e.clientX, y: e.clientY, record });
    },
    [],
  );

  const handleChangeEditingDraft = useCallback(
    (nextDraft: string) => {
      setEditingCell((prev) => (prev ? { ...prev, draft: nextDraft } : prev));
    },
    [setEditingCell],
  );

  const handleCancelEditing = useCallback(() => {
    setEditingCell(null);
  }, [setEditingCell]);

  const handleSetFocusedCell = useCallback((row: number, col: number) => {
    setFocusedCell((prev) => (prev && prev.row === row && prev.col === col ? prev : { row, col }));
  }, []);

  const focusGridCell = useCallback(
    (rowIdx: number, colIdx: number, extendSelection = false) => {
      if (records.length === 0 || fields.length === 0) return;
      const clampedRow = Math.max(0, Math.min(records.length - 1, rowIdx));
      const clampedCol = Math.max(0, Math.min(fields.length - 1, colIdx));
      setFocusedCell((prev) =>
        prev && prev.row === clampedRow && prev.col === clampedCol
          ? prev
          : { row: clampedRow, col: clampedCol },
      );
      if (extendSelection) {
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
        const nextTop = computeScrollTopForRow(
          clampedRow,
          rowHeight,
          container.scrollTop,
          container.clientHeight,
        );
        if (nextTop !== null) {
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
    [fields.length, records.length, rowHeight, setScrollTop],
  );

  // Focus newly added row automatically when inline "+ Add row" completes
  useEffect(() => {
    if (!pendingFocusNewRowRef.current || records.length === 0) return;
    pendingFocusNewRowRef.current = false;
    const colIdx = findFirstEditableColumnIndex(fields);
    focusGridCell(records.length - 1, colIdx);
  }, [fields, focusGridCell, records.length]);

  const startEditing = useCallback(
    (rowIdx: number, colIdx: number, initialDraftOverride?: string) => {
      const record = records[rowIdx];
      const field = fields[colIdx];
      if (!record || !field || !isInlineTextEditableCell(field, record)) return;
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
    },
    [fields, records, setEditingCell],
  );

  const moveNextAfterCommit = useCallback(
    (rowIdx: number, colIdx: number, deltaCol: number, deltaRow: number) => {
      const next = resolveNextCellAfterMove(
        rowIdx,
        colIdx,
        deltaCol,
        deltaRow,
        records.length,
        fields.length,
      );
      if (next) {
        focusGridCell(next.row, next.col);
      }
    },
    [fields.length, focusGridCell, records.length],
  );

  // Column resize via Pointer Events (zero third-party DnD/table dependency)
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
    };
  }, []);

  const startColumnResize = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>, field: TableField) => {
      e.preventDefault();
      e.stopPropagation();
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;

      const startX = e.clientX;
      const startWidth = getColWidth(field);
      setResizingKey(field.field_key);
      let latestWidth = startWidth;
      let cleanedUp = false;

      const onMove = (ev: PointerEvent) => {
        const next = clampColumnResizeWidth(startWidth, ev.clientX - startX);
        latestWidth = next;
        setLiveWidths((prev) => ({ ...prev, [field.field_key]: next }));
      };

      const cleanupListeners = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        if (resizeCleanupRef.current === cleanupListeners) {
          resizeCleanupRef.current = null;
        }
      };

      const onUp = () => {
        cleanupListeners();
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

      resizeCleanupRef.current = cleanupListeners;
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [getColWidth, onChangeColumnWidth],
  );

  const autoFitColumn = useCallback(
    (field: TableField) => {
      const fitted = computeAutoFitColumnWidth(field, visibleRows, locale);
      onChangeColumnWidth?.(field.field_key, fitted);
    },
    [locale, onChangeColumnWidth, visibleRows],
  );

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
    const range = resolveCopyRange(normalizedRange, focusedCell);
    if (!range) return;

    const { matrix, count } = buildSelectionCopyMatrix(records, fields, range);
    if (count === 0) return;
    e.preventDefault();
    const tsv = serializeCellsToTsv(matrix);
    e.clipboardData.setData("text/plain", tsv);
    toneToast.success(t("tables.ext.copiedSelection", { cells: count }));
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
    const start = resolvePasteStart(normalizedRange, focusedCell);
    if (!start) return;
    void onPasteMatrix(start.startRow, start.startCol, matrix);
  }

  const effectiveSummaries = useMemo(
    () => computeEffectiveColumnSummaries(fields, records, serverColumnSummaries),
    [fields, records, serverColumnSummaries],
  );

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

  const totalColSpan = computeTotalColSpan(columnWindow, hasQuickAddCol);
  const aiSelectionResolution = useMemo(
    () =>
      resolveAiSelectionTargets({
        fields,
        records,
        selectionRange,
        selectedRowIds,
      }),
    [fields, records, selectedRowIds, selectionRange],
  );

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
      {onRunAiSelection &&
        (aiSelectionResolution.canRunAiFill || (aiRunningCells?.size ?? 0) > 0) && (
          <div className="sticky top-0 left-0 z-40 border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-1.5">
            <TablesAiSelectionBar
              resolution={aiSelectionResolution}
              runningCount={aiRunningCells?.size ?? 0}
              onRunSelection={onRunAiSelection}
              onDismiss={() => setSelectionRange(null)}
            />
          </div>
        )}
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
          {hasQuickAddCol && <col style={{ width: `${ADD_COL_WIDTH}px` }} />}
        </colgroup>

        <TablesGridHeader
          fieldsCount={fields.length}
          columnWindow={columnWindow}
          renderedColumns={renderedColumns}
          allSelected={allSelected}
          sortState={sortState}
          freezePrimary={freezePrimary}
          resizingKey={resizingKey}
          canResizeColumns={Boolean(onChangeColumnWidth)}
          onToggleSelectAll={onToggleSelectAll}
          onChangeSort={onChangeSort}
          onEditField={onEditField}
          onHideField={onHideField}
          onDeleteField={onDeleteField}
          onRunAiColumn={onRunAiColumn}
          onStartColumnResize={startColumnResize}
          onAutoFitColumn={autoFitColumn}
          onQuickCreateField={onQuickCreateField}
          onOpenAdvancedAddField={onOpenAdvancedAddField}
        />

        <ToneTableBody>
          {rowWindow.topSpacerHeight > 0 && (
            <tr aria-hidden="true">
              <td
                colSpan={totalColSpan}
                style={{ height: `${rowWindow.topSpacerHeight}px`, padding: 0 }}
              />
            </tr>
          )}

          {visibleRows.map((record, visIdx) => {
            const rowIdx = rowWindow.startIndex + visIdx;
            const isCalculating = record.recalc_status === "calculating";
            const rowLevel = getRowAnomalyLevel(record, fields);
            const isSelected = selectedRowIds.has(record.id);

            return (
              <MemoizedGridRowWrapper
                key={record.id}
                record={record}
                isSelected={isSelected}
                rowHeight={rowHeight}
                onRowContextMenu={handleRowContextMenu}
              >
                {/* Opaque sticky index column (prevents horizontal scroll bleed-through) */}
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
                      aria-label={t("tables.ext.selectRow", { num: record.auto_number })}
                    />
                    <ToneButton
                      variant="ghost"
                      size="xs"
                      onClick={() => onOpenRecordDetail(record)}
                      title={
                        record.search_score
                          ? `${t("tables.ext.openDetails")} · ${t("tables.search.relevanceBadge", {
                              score: formatHybridSearchScore(record.search_score) ?? "",
                            })}`
                          : t("tables.ext.openDetails")
                      }
                      aria-label={`${t("tables.ext.openDetails")} #${record.auto_number}`}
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
                  const cellId = `${record.id}:${field.field_key}`;
                  const isEditing =
                    editingCell?.recordId === record.id &&
                    editingCell?.fieldKey === field.field_key;
                  const isFocused = focusedCell?.row === rowIdx && focusedCell?.col === colIdx;
                  const inSelection = isGridCellInSelection(normalizedRange, rowIdx, colIdx);

                  return (
                    <Fragment key={field.id}>
                      {insertLeftSpacer && (
                        <ToneTableCell className="border-r-0 p-0" aria-hidden="true" />
                      )}
                      <TablesGridCell
                        record={record}
                        field={field}
                        rowIdx={rowIdx}
                        colIdx={colIdx}
                        isSelected={isSelected}
                        isCalculating={isCalculating}
                        isEditing={isEditing}
                        editingDraft={isEditing ? editingCell.draft : ""}
                        isSaving={savingCellKey === cellId}
                        isAiRunning={Boolean(aiRunningCells?.has(cellId))}
                        isFocused={isFocused}
                        inSelection={inSelection}
                        isFrozenCol={freezePrimary && colIdx === 0}
                        rowDensity={rowDensity}
                        selectionRange={isFocused ? selectionRange : null}
                        relationLabels={relationLabels}
                        isComposingRef={isComposingRef}
                        lastCompositionEndAtRef={lastCompositionEndAtRef}
                        skipNextBlurCommitRef={skipNextBlurCommitRef}
                        onChangeEditingDraft={handleChangeEditingDraft}
                        onCancelEditing={handleCancelEditing}
                        onSetFocusedCell={handleSetFocusedCell}
                        onFocusGridCell={focusGridCell}
                        onStartEditing={startEditing}
                        onMoveNextAfterCommit={moveNextAfterCommit}
                        onCommitCell={onCommitCell}
                        onCommitMultiSelect={onCommitMultiSelect}
                        onClearRange={onClearRange}
                        onToggleCheckbox={onToggleCheckbox}
                        onOpenSourceInspector={onOpenSourceInspector}
                        onOpenDiffSheetForException={onOpenDiffSheetForException}
                        onRunAiCell={onRunAiCell}
                      />
                    </Fragment>
                  );
                })}

                {columnWindow.rightSpacerWidth > 0 && (
                  <ToneTableCell className="border-r-0 p-0" aria-hidden="true" />
                )}

                {hasQuickAddCol && <ToneTableCell className="border-r-0 p-0" aria-hidden="true" />}
              </MemoizedGridRowWrapper>
            );
          })}

          {rowWindow.bottomSpacerHeight > 0 && (
            <tr aria-hidden="true">
              <td
                colSpan={totalColSpan}
                style={{ height: `${rowWindow.bottomSpacerHeight}px`, padding: 0 }}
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
                  <span>{t("tables.ext.quickAddRow")}</span>
                </ToneButton>
              </ToneTableCell>
            </ToneTableRow>
          )}
        </ToneTableBody>

        {/* Sticky Live Column Summary Footer */}
        {records.length > 0 && (
          <TablesGridSummaryFooter
            columnWindow={columnWindow}
            renderedColumns={renderedColumns}
            freezePrimary={freezePrimary}
            summaries={summaries}
            effectiveSummaries={effectiveSummaries}
            sampleRecord={records[0]}
            isServerSummaryScope={isServerSummaryScope}
            hasQuickAddCol={hasQuickAddCol}
            onChangeColumnSummary={onChangeColumnSummary}
          />
        )}
      </ToneTable>

      {records.length === 0 && (
        <TablesGridEmptyState
          hasSearchQuery={hasSearchQuery}
          hasActiveFilters={hasActiveFilters}
          anomalyFilter={anomalyFilter}
          onClearSearch={onClearSearch}
          onClearFilters={onClearFilters}
          onResetAnomalyFilter={onResetAnomalyFilter}
          onQuickAddRow={() => void handleInlineQuickAddRow()}
        />
      )}

      {rowWindow.totalVirtualHeight > 0 && (
        <span className="sr-only">{t("tables.rowsCount", { count: records.length })}</span>
      )}

      {/* Singleton Delegated Row Context Menu */}
      {rowContextMenu && (
        <TablesGridRowContextMenu
          menu={rowContextMenu}
          onClose={() => setRowContextMenu(null)}
          onOpenRecordDetail={onOpenRecordDetail}
          onDuplicateRecord={onDuplicateRecord}
          onCopyRecordRef={onCopyRecordRef}
          onDeleteRecord={onDeleteRecord}
        />
      )}
    </div>
  );
}

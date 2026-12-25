import type {
  ColumnsDefine,
  ListTable as VTableListTable,
  ListTableConstructorOptions,
  TYPES as VTableTypes,
} from "@visactor/vtable";
import { AlertTriangle, Eye, Layers, LocateFixed, Plus, Table2, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { toneToast } from "@/components/ui/toaster";
import { type TableColumnSummary, useDataT } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import {
  type AnomalyFilterMode,
  type AnomalyLevel,
  type ColumnSummaryFn,
  type ConditionalFormatRule,
  type GridSelectionRange,
  TABLE_ROW_HEIGHT_BY_DENSITY,
  type TableRowDensity,
  classifyCellAnomaly,
  getRecordFieldValue,
  hasSourceAnchor,
  parseSpreadsheetClipboard,
  resolveInlineEditKeyAction,
  serializeCellsToTsv,
  shouldIgnoreEnterForIME,
} from "@/lib/tables-ux";
import type { CellSource, TableField, TableFieldType, TableRecord } from "@/types";
import { InlineSelectCellPopover } from "./table-cells";
import {
  formatCellValue,
  isMultiSelectField,
  isRelationField,
  isSingleSelectField,
  normalizeCellSource,
  rawEditValue,
} from "./table-format";
import {
  buildSelectionCopyMatrix,
  computeNextSortState,
  getDefaultColumnWidth,
  isCellReadOnly,
  type TableSortState,
} from "./table-grid-utils";
import { isAttachmentField, isUserField } from "./table-rich-fields";
import { TableFieldEditor } from "./TableFieldEditor";
import { TablesGrid } from "./TablesGrid";
import {
  buildVTableFlatRows,
  formatVTableGroupHeader,
  isCanvas2DSupported,
  resolveVTableCellStyle,
} from "./vtable-grid-utils";
import {
  observeToneThemeChanges,
  resolveVTableTonePalette,
  resolveVTableToneTheme,
  type VTableTonePalette,
} from "./vtable-tone-theme";

export interface TablesVTableGridProps {
  tableId: string;
  spaceSlug: string;
  fields: TableField[];
  records: TableRecord[];
  hasSearchQuery?: boolean;
  hasActiveFilters?: boolean;
  resetScrollKey?: string;
  anomalyFilter: AnomalyFilterMode;
  sortState: TableSortState | null;
  groupBy?: string;
  conditionalRules?: ReadonlyArray<ConditionalFormatRule>;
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
  onCommitCellValue?: (
    record: TableRecord,
    field: TableField,
    nextValue: unknown,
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
  onFocusedCellChange?: (cell: { recordId: string; fieldKey: string } | null) => void;
}

interface FloatingEditorState {
  record: TableRecord;
  field: TableField;
  rowIndex: number;
  colIndex: number;
  left: number;
  top: number;
  width: number;
  height: number;
  draftText: string;
  draftRich: unknown;
}

interface FocusedCanvasCell {
  record: TableRecord;
  field: TableField;
  rowIndex: number;
  colIndex: number;
}

const MIN_CANVAS_HEIGHT = 360;
const MAX_CANVAS_HEIGHT = 640;

export function TablesVTableGrid(props: TablesVTableGridProps) {
  const {
    tableId,
    spaceSlug,
    fields,
    records,
    sortState,
    groupBy,
    conditionalRules,
    rowDensity = "default",
    freezePrimary = true,
    columnWidths = {},
    totalRecords,
    onChangeSort,
    onChangeColumnWidth,
    onCommitCell,
    onCommitCellValue,
    onCommitMultiSelect,
    onPasteMatrix,
    onClearRange,
    onToggleCheckbox,
    onOpenRecordDetail,
    onOpenSourceInspector,
    onOpenDiffSheetForException,
    onQuickAddRow,
    onFocusedCellChange,
  } = props;

  const { locale, t } = useI18n();
  const td = useDataT();
  const canvasSupported = useMemo(() => isCanvas2DSupported(), []);
  const [preferClassicGrid, setPreferClassicGrid] = useState(false);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const vtableRef = useRef<VTableListTable | null>(null);
  const [palette, setPalette] = useState<VTableTonePalette>(() => resolveVTableTonePalette());
  const [floatingEditor, setFloatingEditor] = useState<FloatingEditorState | null>(null);
  const [focusedCell, setFocusedCell] = useState<FocusedCanvasCell | null>(null);
  const [selectionRange, setSelectionRange] = useState<GridSelectionRange | null>(null);
  const [liveStatus, setLiveStatus] = useState("");
  const imeComposingRef = useRef(false);
  const imeEndAtRef = useRef(0);

  const fieldMap = useMemo(() => {
    const map = new Map<string, TableField>();
    for (const f of fields) map.set(f.field_key, f);
    return map;
  }, [fields]);

  const recordById = useMemo(() => {
    const map = new Map<string, TableRecord>();
    for (const r of records) map.set(r.id, r);
    return map;
  }, [records]);

  const groupByField = useMemo(
    () => (groupBy ? (fieldMap.get(groupBy) ?? null) : null),
    [fieldMap, groupBy],
  );

  // Observe light/dark & white-label theme changes dynamically
  useEffect(() => {
    if (!canvasSupported || preferClassicGrid) return;
    return observeToneThemeChanges((nextPalette) => {
      setPalette(nextPalette);
    });
  }, [canvasSupported, preferClassicGrid]);

  const flatRows = useMemo(
    () => buildVTableFlatRows(records, fields, locale, groupByField),
    [fields, groupByField, locale, records],
  );

  const rowHeight = TABLE_ROW_HEIGHT_BY_DENSITY[rowDensity] ?? 48;
  const computedCanvasHeight = useMemo(() => {
    const headerH = 40;
    const est = headerH + Math.max(records.length, 4) * rowHeight + 24;
    return Math.max(MIN_CANVAS_HEIGHT, Math.min(MAX_CANVAS_HEIGHT, est));
  }, [records.length, rowHeight]);

  const openEditorForCell = useCallback(
    (
      rec: TableRecord,
      field: TableField,
      rowIndex: number,
      colIndex: number,
      vCol: number,
      vRow: number,
    ) => {
      if (isCellReadOnly(field, rec) || field.type === "ai") return;
      if (field.type === "checkbox") {
        const cur = Boolean(getRecordFieldValue(rec, field));
        void onToggleCheckbox(rec, field, !cur);
        return;
      }
      const inst = vtableRef.current;
      const rect = inst?.getCellRelativeRect?.(vCol, vRow) ?? {
        left: 72 + colIndex * 160,
        top: 40 + rowIndex * rowHeight,
        width: 184,
        height: rowHeight,
      };
      const curVal = getRecordFieldValue(rec, field);
      setFloatingEditor({
        record: rec,
        field,
        rowIndex,
        colIndex,
        left: Math.max(4, rect.left),
        top: Math.max(4, rect.top),
        width: Math.max(168, rect.width),
        height: Math.max(rowHeight, rect.height),
        draftText: rawEditValue(field, curVal),
        draftRich: curVal,
      });
    },
    [onToggleCheckbox, rowHeight],
  );

  const commitFloatingText = useCallback(async () => {
    if (!floatingEditor) return;
    const { record, field, draftText } = floatingEditor;
    setFloatingEditor(null);
    await onCommitCell(record, field, draftText);
  }, [floatingEditor, onCommitCell]);

  // Mount & synchronize VisActor ListTable Canvas instance
  useEffect(() => {
    if (!canvasSupported || preferClassicGrid) return;
    const container = containerRef.current;
    if (!container || fields.length === 0) return;

    let disposed = false;
    let instance: VTableListTable | null = null;

    void import("@visactor/vtable").then(({ ListTable }) => {
      if (disposed || !containerRef.current) return;

      const columns: ColumnsDefine = [
        {
          field: "__autoNumber",
          title: "#",
          cellType: "text",
          width: 68,
          disableColumnResize: true,
          style: {
            color: palette.inkMuted,
            fontFamily: palette.fontMono,
            fontSize: 12,
            textAlign: "right",
            bgColor: palette.bgSubtle,
          },
        },
        ...fields.map((field) => {
          const isSorted = sortState?.fieldKey === field.field_key;
          const sortIndicator = isSorted ? (sortState.dir === "asc" ? " ↑" : " ↓") : "";
          const width = columnWidths[field.field_key] ?? getDefaultColumnWidth(field);
          return {
            field: field.field_key,
            title: `${field.name}${sortIndicator}`,
            cellType: "text" as const,
            width,
            style: (args: VTableTypes.StylePropertyFunctionArg) => {
              const rawRec =
                typeof args.row === "number"
                  ? (args.table.getRecordByCell(1, args.row) as { __recordId?: string } | undefined)
                  : undefined;
              const rec = rawRec?.__recordId ? recordById.get(rawRec.__recordId) : undefined;
              if (!rec) return {};
              return resolveVTableCellStyle({
                record: rec,
                field,
                fieldMap,
                conditionalRules,
                palette,
                locale: locale === "zh-CN" ? "zh-CN" : "en",
              });
            },
          };
        }),
      ];

      const options: ListTableConstructorOptions = {
        container: containerRef.current,
        records: flatRows,
        columns,
        defaultRowHeight: rowHeight,
        defaultHeaderRowHeight: 40,
        frozenColCount: freezePrimary ? Math.min(2, columns.length) : 1,
        columnResizeMode: "header",
        hover: { highlightMode: "row" },
        select: { headerSelectMode: "inline" },
        keyboardOptions: {
          moveEditCellOnArrowKeys: false,
          copySelected: false,
          pasteValueToCell: false,
        },
        theme: resolveVTableToneTheme(palette),
        ...(groupByField
          ? {
              groupConfig: {
                groupBy: ["__groupKey"],
                enableTreeStickCell: true,
                titleFieldFormat: (rec: { vtableMergeName?: unknown; children?: unknown[] }) =>
                  formatVTableGroupHeader(
                    rec?.vtableMergeName,
                    Array.isArray(rec?.children) ? rec.children.length : 0,
                    groupByField.name,
                    locale,
                  ),
              },
            }
          : {}),
      };

      instance = new ListTable(options);
      vtableRef.current = instance;

      instance.on("resize_column_end", (ev: { col?: number; width?: number }) => {
        if (typeof ev.col !== "number" || typeof ev.width !== "number") return;
        const field = fields[ev.col - 1];
        if (field && onChangeColumnWidth) {
          onChangeColumnWidth(field.field_key, Math.round(ev.width));
        }
      });

      instance.on("click_cell", (ev: { col?: number; row?: number }) => {
        if (typeof ev.col !== "number" || typeof ev.row !== "number") return;
        if (ev.row === 0 && ev.col > 0) {
          const field = fields[ev.col - 1];
          if (field) {
            onChangeSort(computeNextSortState(sortState, field.field_key));
          }
          return;
        }
        const rawRec = instance?.getRecordByRowCol?.(ev.col, ev.row) as
          | { __recordId?: string; __rowIndex?: number }
          | undefined;
        if (!rawRec?.__recordId) return;
        const rec = recordById.get(rawRec.__recordId);
        if (!rec) return;
        if (ev.col === 0) {
          onOpenRecordDetail(rec);
          return;
        }
        const field = fields[ev.col - 1];
        if (!field) return;
        const rIdx = rawRec.__rowIndex ?? 0;
        const cIdx = ev.col - 1;
        setFocusedCell({ record: rec, field, rowIndex: rIdx, colIndex: cIdx });
        setSelectionRange({ startRow: rIdx, startCol: cIdx, endRow: rIdx, endCol: cIdx });
        onFocusedCellChange?.({ recordId: rec.id, fieldKey: field.field_key });
        const valText = formatCellValue(field, getRecordFieldValue(rec, field), rec, locale);
        setLiveStatus(`#${rec.auto_number} ${field.name}: ${valText}`);
        if (field.type === "checkbox" && !rec.locked) {
          void onToggleCheckbox(rec, field, !getRecordFieldValue(rec, field));
        }
      });

      instance.on("dblclick_cell", (ev: { col?: number; row?: number }) => {
        if (
          typeof ev.col !== "number" ||
          typeof ev.row !== "number" ||
          ev.row === 0 ||
          ev.col === 0
        ) {
          return;
        }
        const rawRec = instance?.getRecordByRowCol?.(ev.col, ev.row) as
          | { __recordId?: string; __rowIndex?: number }
          | undefined;
        const rec = rawRec?.__recordId ? recordById.get(rawRec.__recordId) : undefined;
        const field = fields[ev.col - 1];
        if (!rec || !field) return;
        openEditorForCell(rec, field, rawRec?.__rowIndex ?? 0, ev.col - 1, ev.col, ev.row);
      });

      instance.on(
        "selected_cell",
        (ev: {
          ranges?: Array<{
            start: { col: number; row: number };
            end: { col: number; row: number };
          }>;
        }) => {
          const first = ev.ranges?.[0];
          if (!first) return;
          const startCol = Math.max(0, first.start.col - 1);
          const endCol = Math.max(0, first.end.col - 1);
          const startRow = Math.max(0, first.start.row - 1);
          const endRow = Math.max(0, first.end.row - 1);
          setSelectionRange({ startRow, startCol, endRow, endCol });
        },
      );
    });

    return () => {
      disposed = true;
      instance?.release();
      if (vtableRef.current === instance) {
        vtableRef.current = null;
      }
    };
  }, [
    canvasSupported,
    columnWidths,
    conditionalRules,
    fieldMap,
    fields,
    flatRows,
    freezePrimary,
    groupByField,
    locale,
    onChangeColumnWidth,
    onChangeSort,
    onFocusedCellChange,
    onOpenRecordDetail,
    onToggleCheckbox,
    openEditorForCell,
    palette,
    preferClassicGrid,
    recordById,
    rowHeight,
    sortState,
  ]);

  // Keyboard shortcuts on Canvas wrapper: Enter edit, Copy/Paste matrix, Clear range
  const handleContainerKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (floatingEditor) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "c") {
        const range =
          selectionRange ??
          (focusedCell
            ? {
                startRow: focusedCell.rowIndex,
                startCol: focusedCell.colIndex,
                endRow: focusedCell.rowIndex,
                endCol: focusedCell.colIndex,
              }
            : null);
        if (!range) return;
        const minRow = Math.min(range.startRow, range.endRow);
        const maxRow = Math.max(range.startRow, range.endRow);
        const minCol = Math.min(range.startCol, range.endCol);
        const maxCol = Math.max(range.startCol, range.endCol);
        const { matrix, count } = buildSelectionCopyMatrix(records, fields, {
          minRow,
          maxRow,
          minCol,
          maxCol,
        });
        if (count > 0 && typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
          e.preventDefault();
          void navigator.clipboard
            .writeText(serializeCellsToTsv(matrix))
            .then(() => toneToast.success(td("tables.ext.copiedValue")));
        }
        return;
      }

      if ((e.key === "Delete" || e.key === "Backspace") && selectionRange && onClearRange) {
        e.preventDefault();
        void onClearRange(selectionRange);
        return;
      }

      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
      if (e.key === "Enter" && focusedCell) {
        e.preventDefault();
        openEditorForCell(
          focusedCell.record,
          focusedCell.field,
          focusedCell.rowIndex,
          focusedCell.colIndex,
          focusedCell.colIndex + 1,
          focusedCell.rowIndex + 1,
        );
      }
    },
    [
      fields,
      floatingEditor,
      focusedCell,
      onClearRange,
      openEditorForCell,
      records,
      selectionRange,
      td,
    ],
  );

  const handleContainerPaste = useCallback(
    (e: React.ClipboardEvent<HTMLDivElement>) => {
      if (floatingEditor || !onPasteMatrix || !focusedCell) return;
      const text = e.clipboardData.getData("text/plain");
      if (!text) return;
      const matrix = parseSpreadsheetClipboard(text);
      if (matrix.length === 0) return;
      e.preventDefault();
      void onPasteMatrix(focusedCell.rowIndex, focusedCell.colIndex, matrix);
    },
    [floatingEditor, focusedCell, onPasteMatrix],
  );

  // Graceful fallback to lightweight DOM TablesGrid in non-Canvas/SSR/test or classic mode
  if (!canvasSupported || preferClassicGrid || records.length === 0) {
    return (
      <div className="min-w-0 max-w-full">
        {canvasSupported && records.length > 0 && (
          <div className="flex items-center justify-between border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-1.5 text-[length:var(--tone-text-xs)]">
            <span className="text-[var(--tone-ink-muted)]">
              {t("tables.vtable.classicModeHint")}
            </span>
            <ToneButton
              variant="ghost"
              size="xs"
              onClick={() => setPreferClassicGrid(false)}
              className="gap-1.5"
            >
              <Layers className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("tables.vtable.switchToCanvas")}
            </ToneButton>
          </div>
        )}
        <TablesGrid {...props} />
      </div>
    );
  }

  const focusedSource = focusedCell
    ? normalizeCellSource(focusedCell.record.cell_sources?.[focusedCell.field.field_key])
    : undefined;
  const focusedAnomaly = focusedCell
    ? classifyCellAnomaly(
        focusedCell.field,
        getRecordFieldValue(focusedCell.record, focusedCell.field),
        focusedSource,
        locale === "zh-CN" ? "zh-CN" : "en",
      )
    : null;

  return (
    <div
      tabIndex={0}
      onKeyDown={handleContainerKeyDown}
      onPaste={handleContainerPaste}
      className="tone-focus relative min-w-0 max-w-full"
    >
      {/* Hidden live region for keyboard / screen-reader cell focus announcements */}
      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {liveStatus}
      </div>

      {/* Top Canvas Status & Focused Cell Action Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-1.5 text-[length:var(--tone-text-xs)]">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <ToneBadge tone="info" size="sm">
            {t("tables.vtable.canvasEngineBadge")}
          </ToneBadge>
          {groupByField && (
            <ToneBadge tone="neutral" size="sm">
              <Layers className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("tables.vtable.groupedByBadge", { field: groupByField.name })}
            </ToneBadge>
          )}
          {focusedCell && (
            <div className="flex items-center gap-1.5">
              <span className="tone-tabular text-[var(--tone-ink-muted)]">
                #{focusedCell.record.auto_number} · {focusedCell.field.name}
              </span>
              <ToneButton
                variant="ghost"
                size="xs"
                onClick={() => onOpenRecordDetail(focusedCell.record)}
                className="h-6 gap-1 px-1.5"
              >
                <Eye className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {td("tables.ext.openDetails")}
              </ToneButton>
              {hasSourceAnchor(focusedSource) && focusedSource && (
                <ToneButton
                  variant="ghost"
                  size="xs"
                  onClick={() =>
                    onOpenSourceInspector({
                      rowLabel: `#${focusedCell.record.auto_number}`,
                      fieldName: focusedCell.field.name,
                      displayValue: formatCellValue(
                        focusedCell.field,
                        getRecordFieldValue(focusedCell.record, focusedCell.field),
                        focusedCell.record,
                        locale,
                      ),
                      source: focusedSource,
                      anomalyLevel: focusedAnomaly?.level ?? "none",
                      anomalyReason: focusedAnomaly?.reason,
                    })
                  }
                  className="h-6 gap-1 px-1.5 text-[var(--tone-info-ink)]"
                >
                  <LocateFixed
                    className="h-3 w-3"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("tables.vtable.inspectSource")}
                </ToneButton>
              )}
              {focusedAnomaly?.isAnomaly && (
                <ToneButton
                  variant="ghost"
                  size="xs"
                  onClick={onOpenDiffSheetForException}
                  className="h-6 gap-1 px-1.5 text-[var(--tone-danger-ink)]"
                >
                  <AlertTriangle
                    className="h-3 w-3"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("tables.vtable.reviewException")}
                </ToneButton>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <ToneButton
            variant="ghost"
            size="xs"
            onClick={() => void onQuickAddRow()}
            className="h-6 gap-1 px-2"
          >
            <Plus className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("tables.newRow")}
          </ToneButton>
          <ToneButton
            variant="ghost"
            size="xs"
            onClick={() => setPreferClassicGrid(true)}
            className="h-6 gap-1 px-2 text-[var(--tone-ink-muted)]"
          >
            <Table2 className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("tables.vtable.switchToClassic")}
          </ToneButton>
        </div>
      </div>

      {/* VisActor VTable 60fps Canvas Viewport */}
      <div className="relative w-full overflow-hidden">
        <div
          ref={containerRef}
          data-testid="tables-vtable-canvas"
          style={{ height: `${computedCanvasHeight}px` }}
          className="w-full"
        />

        {/* Exact-coordinate Tone UI DOM Floating Overlay Editor */}
        {floatingEditor && (
          <div
            data-testid="vtable-floating-editor"
            style={{
              left: `${floatingEditor.left}px`,
              top: `${floatingEditor.top}px`,
              minWidth: `${floatingEditor.width}px`,
              minHeight: `${floatingEditor.height}px`,
            }}
            className="absolute z-30 flex items-center rounded-[var(--tone-radius-sm)] border-2 border-[var(--tone-accent)] bg-[var(--tone-bg-popover)] p-1 shadow-[var(--tone-shadow-md)]"
          >
            {isSingleSelectField(floatingEditor.field) ||
            isMultiSelectField(floatingEditor.field) ? (
              <InlineSelectCellPopover
                field={floatingEditor.field}
                mode={isMultiSelectField(floatingEditor.field) ? "multi" : "single"}
                value={floatingEditor.draftRich}
                open
                onOpenChange={(open) => {
                  if (!open) setFloatingEditor(null);
                }}
                onCommitSingle={(nextVal) => {
                  void onCommitCell(floatingEditor.record, floatingEditor.field, nextVal);
                  setFloatingEditor(null);
                }}
                onCommitMulti={(nextVals) => {
                  setFloatingEditor((prev) => (prev ? { ...prev, draftRich: nextVals } : null));
                  if (onCommitMultiSelect) {
                    void onCommitMultiSelect(floatingEditor.record, floatingEditor.field, nextVals);
                  }
                }}
                trigger={
                  <ToneButton variant="secondary" size="xs" className="w-full justify-between">
                    <span className="truncate">{floatingEditor.field.name}</span>
                  </ToneButton>
                }
              />
            ) : isUserField(floatingEditor.field) ||
              isAttachmentField(floatingEditor.field) ||
              isRelationField(floatingEditor.field) ? (
              <div className="w-72 space-y-2 p-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]">
                    {floatingEditor.field.name}
                  </span>
                  <ToneButton
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t("common.close")}
                    onClick={() => setFloatingEditor(null)}
                  >
                    <X className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                  </ToneButton>
                </div>
                <TableFieldEditor
                  tableId={tableId}
                  spaceSlug={spaceSlug}
                  field={floatingEditor.field}
                  value={floatingEditor.draftRich}
                  record={floatingEditor.record}
                  onChange={(nextVal) => {
                    setFloatingEditor((prev) => (prev ? { ...prev, draftRich: nextVal } : null));
                    if (onCommitCellValue) {
                      void onCommitCellValue(floatingEditor.record, floatingEditor.field, nextVal);
                    }
                  }}
                />
              </div>
            ) : (
              <ToneInput
                size="sm"
                autoFocus
                value={floatingEditor.draftText}
                onCompositionStart={() => {
                  imeComposingRef.current = true;
                }}
                onCompositionEnd={() => {
                  imeComposingRef.current = false;
                  imeEndAtRef.current = Date.now();
                }}
                onChange={(e) =>
                  setFloatingEditor((prev) =>
                    prev ? { ...prev, draftText: e.target.value } : null,
                  )
                }
                onBlur={() => void commitFloatingText()}
                onKeyDown={(e) => {
                  if (shouldIgnoreEnterForIME(e, imeComposingRef.current, imeEndAtRef.current)) {
                    return;
                  }
                  const action = resolveInlineEditKeyAction(
                    e,
                    imeComposingRef.current,
                    imeEndAtRef.current,
                  );
                  if (action === "commit") {
                    e.preventDefault();
                    void commitFloatingText();
                  } else if (action === "cancel") {
                    e.preventDefault();
                    setFloatingEditor(null);
                  }
                }}
                className="h-8 w-full border-0 bg-transparent shadow-none focus-visible:ring-0"
              />
            )}
          </div>
        )}
      </div>

      {/* Bottom Summary Hint Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
        <span className="tone-tabular">
          {t("tables.vtable.rowCountSummary", {
            loaded: records.length,
            total: totalRecords ?? records.length,
          })}
        </span>
        <span>{t("tables.vtable.dblClickEditHint")}</span>
      </div>
    </div>
  );
}

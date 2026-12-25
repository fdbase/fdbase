import type {
  ColumnsDefine,
  ListTable as VTableListTable,
  ListTableConstructorOptions,
  TYPES as VTableTypes,
} from "@visactor/vtable";
import {
  AlertTriangle,
  Eye,
  Layers,
  LocateFixed,
  Pencil,
  Plus,
  Sparkles,
  Table2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSpinner } from "@/components/ui/spinner";
import { toneToast } from "@/components/ui/toaster";
import { type TableColumnSummary } from "@/lib/api-data";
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
  serializeCellsToTsv,
} from "@/lib/tables-ux";
import type { CellSource, TableField, TableFieldType, TableRecord } from "@/types";
import { formatHybridSearchScore, resolveAiSelectionTargets } from "./table-ai-fill-utils";
import {
  formatCellValue,
  isRelationField,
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
import type { ActiveCellDraft, TableCollaboratorPresence } from "./table-realtime-utils";
import { isAttachmentField, isUserField } from "./table-rich-fields";
import { TablesAiSelectionBar } from "./TablesAiSelectionBar";
import { TablesGrid } from "./TablesGrid";
import { TablesPresenceOverlay, useVTablePresenceOverlay } from "./TablesPresenceOverlay";
import {
  TablesVTableOverlays,
  clampFixedOverlayCoords,
  type VTableCanvasContextMenuState,
  type VTableFloatingEditorState,
} from "./TablesVTableOverlays";
import {
  buildVTableFlatRows,
  buildVTableSummaryRow,
  formatVTableCellText,
  formatVTableGroupHeader,
  isCanvas2DSupported,
  resolvePeerForCell,
  resolveVTableCellStyle,
  type VTableFlatRow,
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
  showSummaries?: boolean;
  serverColumnSummaries?: Readonly<Record<string, TableColumnSummary>>;
  totalRecords?: number;
  hasMoreRecords?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
  relationLabels?: ReadonlyMap<string, string>;
  peers?: ReadonlyArray<TableCollaboratorPresence>;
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
  onFocusedCellChange?: (
    cell: { recordId: string; fieldKey: string; editing?: boolean } | null,
  ) => void;
  onActiveDraftChange?: (draft: ActiveCellDraft | null) => void;
  aiRunningCells?: ReadonlySet<string>;
  onRunAiColumn?: (field: TableField, mode: "all" | "empty_only") => Promise<void>;
  onRunAiSelection?: (
    recordIds: string[],
    fieldKeys: string[],
    promptOverride?: string,
  ) => Promise<void>;
  onRunAiCell?: (record: TableRecord, field: TableField) => Promise<void>;
}

interface FocusedCanvasCell {
  record: TableRecord;
  field: TableField;
  rowIndex: number;
  colIndex: number;
  vCol: number;
  vRow: number;
}

const DATA_COL_OFFSET = 2; // col 0 = checkbox, col 1 = # auto_number
const MIN_CANVAS_HEIGHT = 360;
const MAX_CANVAS_HEIGHT = 640;

export function TablesVTableGrid(props: TablesVTableGridProps) {
  const {
    tableId,
    spaceSlug,
    fields,
    records,
    resetScrollKey,
    sortState,
    groupBy,
    conditionalRules,
    selectedRowIds,
    rowDensity = "default",
    freezePrimary = true,
    columnWidths = {},
    summaries,
    showSummaries = false,
    serverColumnSummaries,
    totalRecords,
    hasMoreRecords = false,
    loadingMore = false,
    onLoadMore,
    peers,
    onChangeSort,
    onChangeColumnWidth,
    onChangeColumnSummary,
    onHideField,
    onToggleSelectRow,
    onToggleSelectAll,
    onCommitCell,
    onCommitCellValue,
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
    onQuickAddRow,
    onFocusedCellChange,
    onActiveDraftChange,
    aiRunningCells,
    onRunAiColumn,
    onRunAiSelection,
    onRunAiCell,
  } = props;

  const { locale, t } = useI18n();
  const canvasSupported = useMemo(() => isCanvas2DSupported(), []);
  const [preferClassicGrid, setPreferClassicGrid] = useState(false);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const vtableRef = useRef<VTableListTable | null>(null);
  const lastScrollResetRef = useRef<string | undefined>(resetScrollKey);
  const loadMoreTriggeredRef = useRef<number>(0);

  const [palette, setPalette] = useState<VTableTonePalette>(() => resolveVTableTonePalette());
  const [floatingEditor, setFloatingEditor] = useState<VTableFloatingEditorState | null>(null);
  const [focusedCell, setFocusedCell] = useState<FocusedCanvasCell | null>(null);
  const [selectionRange, setSelectionRange] = useState<GridSelectionRange | null>(null);
  const [contextMenu, setContextMenu] = useState<VTableCanvasContextMenuState | null>(null);
  const [liveStatus, setLiveStatus] = useState("");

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

  useEffect(() => {
    if (!canvasSupported || preferClassicGrid) return;
    return observeToneThemeChanges((nextPalette) => {
      setPalette(nextPalette);
    });
  }, [canvasSupported, preferClassicGrid]);

  const flatRows = useMemo(
    () =>
      buildVTableFlatRows(records, fields, locale, groupByField, selectedRowIds, aiRunningCells),
    [aiRunningCells, fields, groupByField, locale, records, selectedRowIds],
  );

  const summaryRow = useMemo(
    () =>
      groupByField
        ? null
        : buildVTableSummaryRow({
            records,
            fields,
            summaries,
            serverColumnSummaries,
            showSummaries,
            locale,
          }),
    [fields, groupByField, locale, records, serverColumnSummaries, showSummaries, summaries],
  );

  const rowsForTable = useMemo<VTableFlatRow[]>(
    () => (summaryRow ? [...flatRows, summaryRow] : flatRows),
    [flatRows, summaryRow],
  );

  const rowHeight = TABLE_ROW_HEIGHT_BY_DENSITY[rowDensity] ?? 48;
  const computedCanvasHeight = useMemo(() => {
    const headerH = 40;
    const extraSummary = summaryRow ? rowHeight : 0;
    const est = headerH + Math.max(records.length, 4) * rowHeight + extraSummary + 24;
    return Math.max(MIN_CANVAS_HEIGHT, Math.min(MAX_CANVAS_HEIGHT, est));
  }, [records.length, rowHeight, summaryRow]);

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
      const containerRect = containerRef.current?.getBoundingClientRect();
      const relRect = inst?.getCellRelativeRect?.(vCol, vRow) ?? {
        left: 112 + colIndex * 160,
        top: 40 + rowIndex * rowHeight,
        width: 184,
        height: rowHeight,
      };
      const isRichPopup = isUserField(field) || isAttachmentField(field) || isRelationField(field);
      const editorW = isRichPopup ? 304 : Math.max(176, relRect.width);
      const editorH = isRichPopup ? 220 : Math.max(rowHeight, relRect.height);
      const rawLeft = (containerRect?.left ?? 0) + relRect.left;
      const rawTop = (containerRect?.top ?? 0) + relRect.top;
      const { left: fixedLeft, top: fixedTop } = clampFixedOverlayCoords(
        rawLeft,
        rawTop,
        editorW,
        editorH,
      );
      const curVal = getRecordFieldValue(rec, field);
      const rawText = rawEditValue(field, curVal);

      setContextMenu(null);
      setFloatingEditor({
        record: rec,
        field,
        rowIndex,
        colIndex,
        vCol,
        vRow,
        fixedLeft,
        fixedTop,
        width: Math.max(176, relRect.width),
        height: Math.max(rowHeight, relRect.height),
        draftText: rawText,
        draftRich: curVal,
      });
      onActiveDraftChange?.({
        recordId: rec.id,
        fieldKey: field.field_key,
        localValue: curVal,
        baseVersion: rec.data_version,
      });
      onFocusedCellChange?.({ recordId: rec.id, fieldKey: field.field_key, editing: true });
    },
    [onActiveDraftChange, onFocusedCellChange, onToggleCheckbox, rowHeight],
  );

  const closeFloatingEditor = useCallback(() => {
    setFloatingEditor(null);
    onActiveDraftChange?.(null);
  }, [onActiveDraftChange]);

  const commitFloatingText = useCallback(async () => {
    if (!floatingEditor) return;
    const { record, field, draftText, vCol, vRow } = floatingEditor;
    closeFloatingEditor();
    const ok = await onCommitCell(record, field, draftText);
    if (ok !== false) {
      const inst = vtableRef.current;
      if (inst && typeof inst.changeCellValue === "function") {
        const previewText = formatVTableCellText(field, draftText, record, locale);
        try {
          inst.changeCellValue(vCol, vRow, previewText, false, false, true);
        } catch {
          // Next setRecords sync will refresh cleanly.
        }
      }
    }
  }, [closeFloatingEditor, floatingEditor, locale, onCommitCell]);

  // Keep a stable ref of all dynamic props/callbacks so VTable NEVER destroys & rebuilds Canvas!
  const latestRef = useRef({
    fields,
    fieldMap,
    records,
    recordById,
    sortState,
    columnWidths,
    conditionalRules,
    palette,
    locale,
    peers,
    aiRunningCells,
    groupByField,
    hasMoreRecords,
    loadingMore,
    onLoadMore,
    onChangeSort,
    onChangeColumnWidth,
    onToggleSelectRow,
    onToggleSelectAll,
    onToggleCheckbox,
    onOpenRecordDetail,
    onFocusedCellChange,
    openEditorForCell,
  });
  useEffect(() => {
    latestRef.current = {
      fields,
      fieldMap,
      records,
      recordById,
      sortState,
      columnWidths,
      conditionalRules,
      palette,
      locale,
      peers,
      aiRunningCells,
      groupByField,
      hasMoreRecords,
      loadingMore,
      onLoadMore,
      onChangeSort,
      onChangeColumnWidth,
      onToggleSelectRow,
      onToggleSelectAll,
      onToggleCheckbox,
      onOpenRecordDetail,
      onFocusedCellChange,
      openEditorForCell,
    };
  });

  const buildColumns = useCallback((): ColumnsDefine => {
    const cur = latestRef.current;
    return [
      {
        field: "__selected",
        title: "",
        headerType: "checkbox",
        cellType: "checkbox",
        width: 42,
        disableColumnResize: true,
        style: {
          textAlign: "center",
          bgColor: cur.palette.bgSubtle,
        },
      },
      {
        field: "__autoNumber",
        title: "#",
        cellType: "text",
        width: 64,
        disableColumnResize: true,
        style: {
          color: cur.palette.inkMuted,
          fontFamily: cur.palette.fontMono,
          fontSize: 12,
          textAlign: "right",
          bgColor: cur.palette.bgSubtle,
        },
      },
      ...cur.fields.map((field) => {
        const isSorted = cur.sortState?.fieldKey === field.field_key;
        const sortIndicator = isSorted ? (cur.sortState?.dir === "asc" ? " ↑" : " ↓") : "";
        const width = cur.columnWidths[field.field_key] ?? getDefaultColumnWidth(field);
        return {
          field: field.field_key,
          title: `${field.name}${sortIndicator}`,
          cellType: "text" as const,
          width,
          style: (args: VTableTypes.StylePropertyFunctionArg) => {
            const snap = latestRef.current;
            const rawRec =
              typeof args.row === "number"
                ? (args.table.getRecordByCell(1, args.row) as VTableFlatRow | undefined)
                : undefined;
            if (rawRec?.__isSummaryRow) {
              return {
                bgColor: snap.palette.bgSubtle,
                color: snap.palette.inkSecondary,
                fontWeight: 600,
                fontFamily: snap.palette.fontMono,
                fontSize: 12,
              };
            }
            const rec = rawRec?.__recordId ? snap.recordById.get(rawRec.__recordId) : undefined;
            if (!rec) return {};
            const activePeer = resolvePeerForCell(snap.peers, rec.id, field.field_key);
            const isAiRunning = Boolean(snap.aiRunningCells?.has(`${rec.id}:${field.field_key}`));
            return resolveVTableCellStyle({
              record: rec,
              field,
              fieldMap: snap.fieldMap,
              conditionalRules: snap.conditionalRules,
              palette: snap.palette,
              locale: snap.locale === "zh-CN" ? "zh-CN" : "en",
              activePeer,
              isAiRunning,
            });
          },
        };
      }),
    ];
  }, []);

  const { boxes: presenceBoxes, schedule: schedulePresenceOverlayUpdate } =
    useVTablePresenceOverlay({
      vtableRef,
      containerRef,
      peers,
      records,
      fields,
      columnWidths,
      colOffset: DATA_COL_OFFSET,
      headerHeight: 40,
      fallbackHeight: computedCanvasHeight,
    });

  const hasFields = fields.length > 0;
  const groupByKey = groupByField?.field_key ?? "";

  // Effect 1: Mount/Unmount VisActor ListTable ONCE per tableId / groupByKey (zero rebuild on edits!)
  useEffect(() => {
    if (!canvasSupported || preferClassicGrid || !hasFields) return;
    const container = containerRef.current;
    if (!container) return;

    let disposed = false;
    let instance: VTableListTable | null = null;

    void import("@visactor/vtable").then(({ ListTable }) => {
      if (disposed || !containerRef.current) return;
      const snap = latestRef.current;
      const columns = buildColumns();

      const options: ListTableConstructorOptions = {
        container: containerRef.current,
        records: rowsForTable,
        columns,
        defaultRowHeight: rowHeight,
        defaultHeaderRowHeight: 40,
        frozenColCount: freezePrimary
          ? Math.min(DATA_COL_OFFSET + 1, columns.length)
          : DATA_COL_OFFSET,
        bottomFrozenRowCount: summaryRow ? 1 : 0,
        columnResizeMode: "header",
        hover: { highlightMode: "row" },
        select: { headerSelectMode: "inline" },
        keyboardOptions: {
          moveEditCellOnArrowKeys: false,
          copySelected: false,
          pasteValueToCell: false,
        },
        theme: resolveVTableToneTheme(snap.palette),
        ...(snap.groupByField
          ? {
              groupConfig: {
                groupBy: ["__groupKey"],
                enableTreeStickCell: true,
                titleFieldFormat: (rec: { vtableMergeName?: unknown; children?: unknown[] }) =>
                  formatVTableGroupHeader(
                    rec?.vtableMergeName,
                    Array.isArray(rec?.children) ? rec.children.length : 0,
                    latestRef.current.groupByField?.name ?? "",
                    latestRef.current.locale,
                  ),
              },
            }
          : {}),
      };

      instance = new ListTable(options);
      vtableRef.current = instance;

      instance.on("resize_column_end", (ev: { col?: number; width?: number }) => {
        if (typeof ev.col !== "number" || typeof ev.width !== "number") return;
        const field = latestRef.current.fields[ev.col - DATA_COL_OFFSET];
        if (field && latestRef.current.onChangeColumnWidth) {
          latestRef.current.onChangeColumnWidth(field.field_key, Math.round(ev.width));
        }
        schedulePresenceOverlayUpdate();
      });

      instance.on(
        "checkbox_state_change",
        (ev: { col?: number; row?: number; checked?: boolean }) => {
          if (ev.col !== 0) return;
          if (ev.row === 0) {
            latestRef.current.onToggleSelectAll(Boolean(ev.checked));
            return;
          }
          if (typeof ev.row !== "number") return;
          const rawRec = instance?.getRecordByCell?.(1, ev.row) as VTableFlatRow | undefined;
          if (!rawRec?.__recordId || rawRec.__isSummaryRow) return;
          latestRef.current.onToggleSelectRow(rawRec.__recordId, Boolean(ev.checked));
        },
      );

      instance.on("click_cell", (ev: { col?: number; row?: number }) => {
        setContextMenu(null);
        if (typeof ev.col !== "number" || typeof ev.row !== "number") return;
        const cur = latestRef.current;
        if (ev.row === 0) {
          if (ev.col >= DATA_COL_OFFSET) {
            const field = cur.fields[ev.col - DATA_COL_OFFSET];
            if (field) {
              cur.onChangeSort(computeNextSortState(cur.sortState, field.field_key));
            }
          }
          return;
        }
        if (ev.col === 0) return;
        const rawRec = instance?.getRecordByCell?.(ev.col, ev.row) as VTableFlatRow | undefined;
        if (!rawRec?.__recordId || rawRec.__isSummaryRow) return;
        const rec = cur.recordById.get(rawRec.__recordId);
        if (!rec) return;
        if (ev.col === 1) {
          cur.onOpenRecordDetail(rec);
          return;
        }
        const field = cur.fields[ev.col - DATA_COL_OFFSET];
        if (!field) return;
        const rIdx = rawRec.__rowIndex ?? 0;
        const cIdx = ev.col - DATA_COL_OFFSET;
        setFocusedCell({
          record: rec,
          field,
          rowIndex: rIdx,
          colIndex: cIdx,
          vCol: ev.col,
          vRow: ev.row,
        });
        setSelectionRange({ startRow: rIdx, startCol: cIdx, endRow: rIdx, endCol: cIdx });
        cur.onFocusedCellChange?.({ recordId: rec.id, fieldKey: field.field_key, editing: false });
        const valText = formatCellValue(field, getRecordFieldValue(rec, field), rec, cur.locale);
        setLiveStatus(`#${rec.auto_number} ${field.name}: ${valText}`);
        if (field.type === "checkbox" && !rec.locked) {
          void cur.onToggleCheckbox(rec, field, !getRecordFieldValue(rec, field));
        }
      });

      instance.on("dblclick_cell", (ev: { col?: number; row?: number }) => {
        if (
          typeof ev.col !== "number" ||
          typeof ev.row !== "number" ||
          ev.row === 0 ||
          ev.col < DATA_COL_OFFSET
        ) {
          return;
        }
        const cur = latestRef.current;
        const rawRec = instance?.getRecordByCell?.(ev.col, ev.row) as VTableFlatRow | undefined;
        if (!rawRec?.__recordId || rawRec.__isSummaryRow) return;
        const rec = cur.recordById.get(rawRec.__recordId);
        const field = cur.fields[ev.col - DATA_COL_OFFSET];
        if (!rec || !field) return;
        cur.openEditorForCell(
          rec,
          field,
          rawRec.__rowIndex ?? 0,
          ev.col - DATA_COL_OFFSET,
          ev.col,
          ev.row,
        );
      });

      instance.on("contextmenu_cell", (ev) => {
        if (typeof ev.col !== "number" || typeof ev.row !== "number") return;
        ev.event?.preventDefault?.();
        const cur = latestRef.current;
        const mouseEvt = ev.event && "clientX" in ev.event ? ev.event : null;
        const clientX = mouseEvt?.clientX ?? 200;
        const clientY = mouseEvt?.clientY ?? 200;
        if (ev.row === 0 && ev.col >= DATA_COL_OFFSET) {
          const field = cur.fields[ev.col - DATA_COL_OFFSET];
          if (field) {
            setContextMenu({ kind: "column", field, x: clientX, y: clientY });
          }
          return;
        }
        if (ev.row > 0) {
          const rawRec = instance?.getRecordByCell?.(ev.col, ev.row) as VTableFlatRow | undefined;
          if (!rawRec?.__recordId || rawRec.__isSummaryRow) return;
          const rec = cur.recordById.get(rawRec.__recordId);
          if (rec) {
            setContextMenu({ kind: "row", record: rec, x: clientX, y: clientY });
          }
        }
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
          const startCol = Math.max(0, first.start.col - DATA_COL_OFFSET);
          const endCol = Math.max(0, first.end.col - DATA_COL_OFFSET);
          const startRaw = instance?.getRecordByCell?.(1, first.start.row) as
            | VTableFlatRow
            | undefined;
          const endRaw = instance?.getRecordByCell?.(1, first.end.row) as VTableFlatRow | undefined;
          const startRow =
            typeof startRaw?.__rowIndex === "number" && startRaw.__rowIndex >= 0
              ? startRaw.__rowIndex
              : Math.max(0, first.start.row - 1);
          const endRow =
            typeof endRaw?.__rowIndex === "number" && endRaw.__rowIndex >= 0
              ? endRaw.__rowIndex
              : Math.max(0, first.end.row - 1);
          setSelectionRange({ startRow, startCol, endRow, endCol });
        },
      );

      instance.on(
        "scroll",
        (ev: {
          scrollDirection?: "horizontal" | "vertical";
          scrollTop?: number;
          scrollHeight?: number;
          scrollRatioY?: number;
        }) => {
          schedulePresenceOverlayUpdate();
          if (ev.scrollDirection !== "vertical") return;
          const cur = latestRef.current;
          if (!cur.hasMoreRecords || cur.loadingMore || !cur.onLoadMore) return;
          const now = Date.now();
          if (now - loadMoreTriggeredRef.current < 350) return;
          const ratioNearBottom = typeof ev.scrollRatioY === "number" && ev.scrollRatioY >= 0.82;
          const pxNearBottom =
            typeof ev.scrollTop === "number" &&
            typeof ev.scrollHeight === "number" &&
            containerRef.current &&
            ev.scrollHeight - ev.scrollTop - containerRef.current.clientHeight < 240;
          if (ratioNearBottom || pxNearBottom) {
            loadMoreTriggeredRef.current = now;
            cur.onLoadMore();
          }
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
    // Intentionally mounted ONLY per table/groupBy lifecycle — incremental updates handled below!
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canvasSupported, groupByKey, hasFields, preferClassicGrid, tableId]);

  // Effect 2: Incremental records & bottom-frozen summary row sync (preserves scroll position!)
  useEffect(() => {
    const inst = vtableRef.current;
    if (!inst) return;
    const shouldResetScroll = lastScrollResetRef.current !== resetScrollKey;
    lastScrollResetRef.current = resetScrollKey;
    const prevTop = shouldResetScroll ? 0 : (inst.scrollTop ?? 0);
    const prevLeft = shouldResetScroll ? 0 : (inst.scrollLeft ?? 0);
    inst.bottomFrozenRowCount = summaryRow ? 1 : 0;
    inst.setRecords(rowsForTable);
    if (!shouldResetScroll && (prevTop > 0 || prevLeft > 0)) {
      inst.setScrollTop(prevTop);
      inst.setScrollLeft(prevLeft);
    }
  }, [resetScrollKey, rowsForTable, summaryRow]);

  // Effect 3: Incremental columns / sort indicator / widths / frozen col sync (NEVER triggered by peer cursor moves!)
  useEffect(() => {
    const inst = vtableRef.current;
    if (!inst || fields.length === 0) return;
    const cols = buildColumns();
    inst.updateColumns(cols);
    inst.setFrozenColCount(
      freezePrimary ? Math.min(DATA_COL_OFFSET + 1, cols.length) : DATA_COL_OFFSET,
    );
  }, [
    aiRunningCells,
    buildColumns,
    columnWidths,
    conditionalRules,
    fields,
    freezePrimary,
    locale,
    sortState,
  ]);

  // Effect 4: Incremental theme sync (light/dark / white-label)
  useEffect(() => {
    const inst = vtableRef.current;
    if (!inst) return;
    inst.updateTheme(resolveVTableToneTheme(palette));
  }, [palette]);

  // Effect 5: Incremental row density sync
  useEffect(() => {
    const inst = vtableRef.current;
    if (!inst) return;
    inst.defaultRowHeight = rowHeight;
    inst.renderWithRecreateCells();
  }, [rowHeight]);

  // Dismiss context menu on outside click or Escape
  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setContextMenu(null);
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [contextMenu]);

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
            .then(() => toneToast.success(t("tables.ext.copiedValue")));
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
          focusedCell.vCol,
          focusedCell.vRow,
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
      t,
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
  const focusedPeer = focusedCell
    ? resolvePeerForCell(peers, focusedCell.record.id, focusedCell.field.field_key)
    : null;
  const focusedScoreLabel = focusedCell
    ? formatHybridSearchScore(focusedCell.record.search_score)
    : null;
  const focusedAiRunning = focusedCell
    ? Boolean(aiRunningCells?.has(`${focusedCell.record.id}:${focusedCell.field.field_key}`))
    : false;

  return (
    <div
      tabIndex={0}
      onKeyDown={handleContainerKeyDown}
      onPaste={handleContainerPaste}
      onBlur={(e) => {
        const nextTarget = e.relatedTarget as Node | null;
        if (!floatingEditor && !e.currentTarget.contains(nextTarget)) {
          onFocusedCellChange?.(null);
        }
      }}
      className="tone-focus relative min-w-0 max-w-full"
    >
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
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="tone-tabular text-[var(--tone-ink-muted)]">
                #{focusedCell.record.auto_number} · {focusedCell.field.name}
              </span>
              {focusedPeer && (
                <ToneBadge tone="info" size="sm">
                  {t("tables.vtable.peerEditingBadge", { name: focusedPeer.display_name })}
                </ToneBadge>
              )}
              {focusedScoreLabel && (
                <ToneBadge tone="neutral" size="sm" className="tone-tabular">
                  {t("tables.search.relevanceBadge", { score: focusedScoreLabel })}
                </ToneBadge>
              )}
              {focusedCell.field.type === "ai" && onRunAiCell && !focusedCell.record.locked && (
                <ToneButton
                  variant="secondary"
                  size="xs"
                  loading={focusedAiRunning}
                  disabled={focusedAiRunning}
                  onClick={() => void onRunAiCell(focusedCell.record, focusedCell.field)}
                  className="h-6 gap-1 px-1.5"
                >
                  <Sparkles
                    className="h-3 w-3"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("tables.aiFill.recalcCell")}
                </ToneButton>
              )}
              <ToneButton
                variant="ghost"
                size="xs"
                onClick={() => onOpenRecordDetail(focusedCell.record)}
                className="h-6 gap-1 px-1.5"
              >
                <Eye className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {t("tables.ext.openDetails")}
              </ToneButton>
              <ToneButton
                variant="ghost"
                size="xs"
                onClick={() => onEditField(focusedCell.field)}
                className="h-6 gap-1 px-1.5"
              >
                <Pencil className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {t("tables.ext.editField")}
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

      {/* Selection-to-Compute AI Fill Floating Bar */}
      {onRunAiSelection &&
        (aiSelectionResolution.canRunAiFill || (aiRunningCells?.size ?? 0) > 0) && (
          <div className="border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)]/60 px-3 py-1.5">
            <TablesAiSelectionBar
              resolution={aiSelectionResolution}
              runningCount={aiRunningCells?.size ?? 0}
              onRunSelection={onRunAiSelection}
              onDismiss={() => setSelectionRange(null)}
            />
          </div>
        )}

      {/* VisActor VTable 60fps Canvas Viewport */}
      <div className="relative w-full">
        <div
          ref={containerRef}
          data-testid="tables-vtable-canvas"
          style={{ height: `${computedCanvasHeight}px` }}
          className="w-full"
        />
        <TablesPresenceOverlay boxes={presenceBoxes} />
      </div>

      <TablesVTableOverlays
        tableId={tableId}
        spaceSlug={spaceSlug}
        floatingEditor={floatingEditor}
        setFloatingEditor={setFloatingEditor}
        closeFloatingEditor={closeFloatingEditor}
        commitFloatingText={commitFloatingText}
        contextMenu={contextMenu}
        setContextMenu={setContextMenu}
        summaries={summaries}
        onChangeSort={onChangeSort}
        onChangeColumnSummary={onChangeColumnSummary}
        onHideField={onHideField}
        onEditField={onEditField}
        onDeleteField={onDeleteField}
        onRunAiColumn={onRunAiColumn}
        onCommitCell={onCommitCell}
        onCommitCellValue={onCommitCellValue}
        onCommitMultiSelect={onCommitMultiSelect}
        onOpenRecordDetail={onOpenRecordDetail}
        onDuplicateRecord={onDuplicateRecord}
        onCopyRecordRef={onCopyRecordRef}
        onDeleteRecord={onDeleteRecord}
        onActiveDraftChange={onActiveDraftChange}
      />

      {/* Bottom Summary & Keyset Infinite Load Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
        <div className="flex items-center gap-2">
          <span className="tone-tabular">
            {t("tables.vtable.rowCountSummary", {
              loaded: records.length,
              total: totalRecords ?? records.length,
            })}
          </span>
          {loadingMore ? (
            <span className="inline-flex items-center gap-1 text-[var(--tone-ink-secondary)]">
              <ToneSpinner size="xs" />
              {t("tables.vtable.loadingMore")}
            </span>
          ) : hasMoreRecords && onLoadMore ? (
            <ToneButton variant="ghost" size="xs" className="h-5 px-1.5" onClick={onLoadMore}>
              {t("tables.vtable.loadMoreBtn")}
            </ToneButton>
          ) : null}
        </div>
        <span>{t("tables.vtable.dblClickEditHint")}</span>
      </div>
    </div>
  );
}

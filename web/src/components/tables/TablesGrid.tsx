import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ExternalLink,
  Eye,
  FunctionSquare,
  Link2,
  LocateFixed,
  Lock,
  MoreHorizontal,
  Pencil,
  Plus,
  Trash2,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneContextMenu } from "@/components/ui/context-menu";
import { ToneDropdownMenu, type ToneDropdownMenuItem } from "@/components/ui/dropdown-menu";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE, ToneStatusIcon } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneSelect } from "@/components/ui/select";
import { ToneSpinner } from "@/components/ui/spinner";
import { ToneSwitch } from "@/components/ui/switch";
import {
  ToneTable,
  ToneTableBody,
  ToneTableCell,
  ToneTableHead,
  ToneTableHeader,
  ToneTableRow,
} from "@/components/ui/table";
import { ToneTooltip } from "@/components/ui/tooltip";
import { useI18n } from "@/lib/i18n";
import { useDataT } from "@/lib/api-data";
import {
  type AnomalyFilterMode,
  type AnomalyLevel,
  classifyCellAnomaly,
  getRecordFieldValue,
  getRowAnomalyLevel,
  hasSourceAnchor,
  resolveInlineEditKeyAction,
  resolveSourceRelPath,
} from "@/lib/tables-ux";
import { toneCn } from "@/lib/tone-cn";
import type { CellSource, TableField, TableRecord } from "@/types";
import {
  extractSelectChoices,
  formatCellValue,
  getFormulaExpr,
  isFormulaField,
  isSingleSelectField,
  normalizeCellSource,
  rawEditValue,
} from "./table-format";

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
  resetScrollKey?: string;
  anomalyFilter: AnomalyFilterMode;
  sortState: TableSortState | null;
  selectedRowIds: ReadonlySet<string>;
  savingCellKey: string | null;
  onChangeSort: (next: TableSortState | null) => void;
  onToggleSelectRow: (recordId: string, checked: boolean) => void;
  onToggleSelectAll: (checked: boolean) => void;
  onCommitCell: (
    record: TableRecord,
    field: TableField,
    nextRaw: string,
  ) => Promise<boolean | void>;
  onToggleCheckbox: (record: TableRecord, field: TableField, next: boolean) => Promise<void>;
  onOpenRecordDetail: (record: TableRecord) => void;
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
  onResetAnomalyFilter: () => void;
  onClearSearch?: () => void;
  onQuickAddRow: () => void;
}

const VIRTUAL_ROW_HEIGHT = 46;
const VIRTUAL_OVERSCAN = 8;

export function TablesGrid({
  fields,
  records,
  hasSearchQuery = false,
  resetScrollKey,
  anomalyFilter,
  sortState,
  selectedRowIds,
  savingCellKey,
  onChangeSort,
  onToggleSelectRow,
  onToggleSelectAll,
  onCommitCell,
  onToggleCheckbox,
  onOpenRecordDetail,
  onCopyRecordRef,
  onDeleteRecord,
  onOpenSourceInspector,
  onOpenDiffSheetForException,
  onEditField,
  onDeleteField,
  onResetAnomalyFilter,
  onClearSearch,
  onQuickAddRow,
}: TablesGridProps) {
  const { locale, toneLocale, t } = useI18n();
  const td = useDataT();

  const containerRef = useRef<HTMLDivElement | null>(null);
  const [scrollState, setScrollState] = useState<{ key?: string; top: number }>({
    key: resetScrollKey,
    top: 0,
  });
  const [viewportHeight, setViewportHeight] = useState(500);
  const [editingState, setEditingState] = useState<{
    key?: string;
    cell: EditingCellState | null;
  }>({ key: resetScrollKey, cell: null });
  const [focusedCell, setFocusedCell] = useState<{ row: number; col: number } | null>(null);
  const isComposingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);
  const skipNextBlurCommitRef = useRef(false);

  const scrollTop = scrollState.key === resetScrollKey ? scrollState.top : 0;
  const setScrollTop = (top: number) => setScrollState({ key: resetScrollKey, top });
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
    const updateSize = () => setViewportHeight(el.clientHeight || 500);
    updateSize();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(updateSize);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return undefined;
  }, []);

  const totalVirtualHeight = records.length * VIRTUAL_ROW_HEIGHT;
  const startIndex = Math.max(0, Math.floor(scrollTop / VIRTUAL_ROW_HEIGHT) - VIRTUAL_OVERSCAN);
  const visibleCount = Math.ceil(viewportHeight / VIRTUAL_ROW_HEIGHT) + VIRTUAL_OVERSCAN * 2;
  const endIndex = Math.min(records.length, startIndex + visibleCount);
  const visibleRows = records.slice(startIndex, endIndex);
  const topSpacerHeight = startIndex * VIRTUAL_ROW_HEIGHT;
  const bottomSpacerHeight = Math.max(0, (records.length - endIndex) * VIRTUAL_ROW_HEIGHT);

  const allSelected = records.length > 0 && records.every((r) => selectedRowIds.has(r.id));

  function focusGridButton(rowIdx: number, colIdx: number) {
    if (records.length === 0 || fields.length === 0) return;
    const clampedRow = Math.max(0, Math.min(records.length - 1, rowIdx));
    const clampedCol = Math.max(0, Math.min(fields.length - 1, colIdx));
    setFocusedCell({ row: clampedRow, col: clampedCol });

    const container = containerRef.current;
    if (container) {
      const headerHeight = 40;
      const rowTop = clampedRow * VIRTUAL_ROW_HEIGHT;
      const rowBottom = rowTop + VIRTUAL_ROW_HEIGHT;
      const visibleTop = container.scrollTop;
      const visibleBottom =
        visibleTop + Math.max(VIRTUAL_ROW_HEIGHT, container.clientHeight - headerHeight);
      if (rowTop < visibleTop) {
        container.scrollTop = rowTop;
        setScrollTop(rowTop);
      } else if (rowBottom > visibleBottom) {
        const nextTop = Math.max(
          0,
          rowBottom - Math.max(VIRTUAL_ROW_HEIGHT, container.clientHeight - headerHeight),
        );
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
          el.focus();
        } else if (retriesLeft > 0) {
          tryFocus(retriesLeft - 1);
        }
      });
    };
    tryFocus(2);
  }

  function startEditing(rowIdx: number, colIdx: number) {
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
      draft: rawEditValue(field, getRecordFieldValue(record, field)),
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
      focusGridButton(nextRow, nextCol);
    }
  }

  return (
    <div
      ref={containerRef}
      onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
      className="tone-scrollbar relative min-h-[320px] max-h-[calc(100dvh-290px)] overflow-auto"
    >
      <ToneTable
        bordered={false}
        density="compact"
        stickyHeader
        wrapperClassName="overflow-visible"
        className="min-w-[680px] text-[length:var(--tone-text-sm)]"
      >
        <ToneTableHeader>
          <ToneTableRow className="hover:bg-transparent">
            <ToneTableHead className="sticky left-0 z-20 w-24 border-r border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-2 font-sans text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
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

            {fields.map((field) => {
              const isFx = isFormulaField(field);
              const expr = getFormulaExpr(field);
              const isSorted = sortState?.fieldKey === field.field_key;
              const sortDir = isSorted ? sortState.dir : null;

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
                <ToneTableHead
                  key={field.id}
                  className="min-w-[140px] max-w-[220px] whitespace-nowrap border-r border-[var(--tone-border-subtle)] px-2.5 py-2 font-medium text-[var(--tone-ink)] last:border-r-0 last:pr-4"
                >
                  <div className="flex items-center justify-between gap-1">
                    <button
                      type="button"
                      title={field.name}
                      onClick={() => {
                        if (!isSorted) onChangeSort({ fieldKey: field.field_key, dir: "asc" });
                        else if (sortDir === "asc")
                          onChangeSort({ fieldKey: field.field_key, dir: "desc" });
                        else onChangeSort(null);
                      }}
                      className="tone-focus flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-[var(--tone-radius-sm)] px-1 py-0.5 text-left hover:bg-[var(--tone-bg-hover)]"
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
                    </button>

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
                </ToneTableHead>
              );
            })}
          </ToneTableRow>
        </ToneTableHeader>

        <ToneTableBody>
          {topSpacerHeight > 0 && (
            <tr aria-hidden="true">
              <td
                colSpan={fields.length + 1}
                style={{ height: `${topSpacerHeight}px`, padding: 0 }}
              />
            </tr>
          )}

          {visibleRows.map((record, visIdx) => {
            const rowIdx = startIndex + visIdx;
            const isCalculating = record.recalc_status === "calculating";
            const rowLevel = getRowAnomalyLevel(record, fields);
            const isSelected = selectedRowIds.has(record.id);
            const rowContextItems: ToneDropdownMenuItem[] = [
              {
                id: "view-detail",
                label: td("tables.ext.openDetails"),
                icon: (
                  <Eye className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                ),
                onSelect: () => onOpenRecordDetail(record),
              },
              ...(onCopyRecordRef
                ? [
                    {
                      id: "copy-ref",
                      label: td("vault.ext.copyUri"),
                      icon: (
                        <Link2
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      ),
                      onSelect: () => onCopyRecordRef(record),
                    },
                  ]
                : []),
              ...(onDeleteRecord
                ? [
                    { type: "separator" as const },
                    {
                      id: "delete-row",
                      label: td("tables.ext.deleteRow"),
                      destructive: true,
                      disabled: Boolean(record.locked),
                      icon: (
                        <Trash2
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      ),
                      onSelect: () => onDeleteRecord(record),
                    },
                  ]
                : []),
            ];

            return (
              <ToneTableRow
                key={record.id}
                data-state={isSelected ? "selected" : undefined}
                style={{ height: `${VIRTUAL_ROW_HEIGHT}px` }}
              >
                <ToneTableCell
                  className={toneCn(
                    "tone-tabular sticky left-0 z-10 border-r border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-1.5 font-sans text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]",
                    rowLevel === "critical" && "border-l-2 border-l-[var(--tone-danger-solid)]",
                    rowLevel === "warning" && "border-l-2 border-l-[var(--tone-warning-solid)]",
                  )}
                >
                  <ToneContextMenu
                    items={rowContextItems}
                    mobileTitle={`#${record.auto_number}`}
                    locale={toneLocale}
                    className="w-full"
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <ToneCheckbox
                        size="sm"
                        checked={isSelected}
                        onCheckedChange={(checked) => onToggleSelectRow(record.id, checked)}
                        aria-label={td("tables.ext.selectRow", { num: record.auto_number })}
                      />
                      <button
                        type="button"
                        onClick={() => onOpenRecordDetail(record)}
                        title={td("tables.ext.openDetails")}
                        aria-label={`${td("tables.ext.openDetails")} #${record.auto_number}`}
                        className="tone-focus tone-touch-target inline-flex cursor-pointer items-center gap-1 rounded-[var(--tone-radius-sm)] px-1 py-0.5 hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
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
                      </button>
                    </div>
                  </ToneContextMenu>
                </ToneTableCell>

                {fields.map((field, colIdx) => {
                  const value = getRecordFieldValue(record, field);
                  const isFx = isFormulaField(field);
                  const isReadOnly = isFx || field.type === "auto_number" || Boolean(record.locked);
                  const cellId = `${record.id}:${field.field_key}`;
                  const isEditing =
                    editingCell?.recordId === record.id &&
                    editingCell?.fieldKey === field.field_key;
                  const isSaving = savingCellKey === cellId;
                  const isFocused = focusedCell?.row === rowIdx && focusedCell?.col === colIdx;
                  const source = normalizeCellSource(record.cell_sources?.[field.field_key]);
                  const sourcePath = resolveSourceRelPath(source);
                  const hasSource = hasSourceAnchor(source);
                  const anomalyInfo = classifyCellAnomaly(field, value, source, locale);
                  const anomaly = anomalyInfo.isAnomaly;
                  const isCritical = anomalyInfo.level === "critical";
                  const isWarning = anomalyInfo.level === "warning";
                  const displayValue = formatCellValue(field, value, record, locale);
                  const selectChoices = isSingleSelectField(field)
                    ? extractSelectChoices(field)
                    : [];
                  const isNumericField =
                    field.type === "currency" ||
                    field.type === "number" ||
                    field.type === "percent";

                  return (
                    <ToneTableCell
                      key={field.id}
                      className={toneCn(
                        "max-w-[240px] border-r border-[var(--tone-border-subtle)] px-2.5 py-1 last:border-r-0 last:pr-4",
                        isFocused && "ring-1 ring-inset ring-[var(--tone-border-strong)]",
                      )}
                    >
                      {isEditing ? (
                        isSingleSelectField(field) && selectChoices.length > 0 ? (
                          <div
                            onKeyDown={(e) => {
                              if (e.key === "Escape") {
                                e.preventDefault();
                                setEditingCell(null);
                                focusGridButton(rowIdx, colIdx);
                              }
                            }}
                          >
                            <ToneSelect
                              size="sm"
                              defaultOpen
                              locale={toneLocale}
                              value={editingCell.draft}
                              options={selectChoices.map((c) => ({ value: c, label: c }))}
                              onOpenChange={(isOpen) => {
                                if (!isOpen) {
                                  setEditingCell(null);
                                  focusGridButton(rowIdx, colIdx);
                                }
                              }}
                              onValueChange={(val) => {
                                setEditingCell(null);
                                void onCommitCell(record, field, val);
                                focusGridButton(rowIdx, colIdx);
                              }}
                            />
                          </div>
                        ) : (
                          <ToneInput
                            size="sm"
                            autoFocus
                            type={field.type === "date" ? "date" : "text"}
                            inputMode={isNumericField ? "decimal" : undefined}
                            className={isNumericField ? "tone-tabular" : undefined}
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
                                focusGridButton(rowIdx, colIdx);
                              }
                            }}
                          />
                        )
                      ) : field.type === "checkbox" ? (
                        <ToneContextMenu
                          items={rowContextItems}
                          mobileTitle={`#${record.auto_number}`}
                          locale={toneLocale}
                          className="w-full"
                        >
                          <div
                            data-grid-cell={`${rowIdx}:${colIdx}`}
                            tabIndex={0}
                            onFocus={() => setFocusedCell({ row: rowIdx, col: colIdx })}
                            onKeyDown={(e) => {
                              if (e.key === "ArrowRight") {
                                e.preventDefault();
                                focusGridButton(rowIdx, colIdx + 1);
                              } else if (e.key === "ArrowLeft") {
                                e.preventDefault();
                                focusGridButton(rowIdx, colIdx - 1);
                              } else if (e.key === "ArrowDown") {
                                e.preventDefault();
                                focusGridButton(rowIdx + 1, colIdx);
                              } else if (e.key === "ArrowUp") {
                                e.preventDefault();
                                focusGridButton(rowIdx - 1, colIdx);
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
                            className="tone-focus flex items-center rounded-[var(--tone-radius-sm)] px-1 py-0.5"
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
                        </ToneContextMenu>
                      ) : (
                        <ToneContextMenu
                          items={rowContextItems}
                          mobileTitle={`#${record.auto_number}`}
                          locale={toneLocale}
                          className="min-w-0 w-full"
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <button
                              type="button"
                              data-grid-cell={`${rowIdx}:${colIdx}`}
                              onFocus={() => setFocusedCell({ row: rowIdx, col: colIdx })}
                              onClick={() => startEditing(rowIdx, colIdx)}
                              onKeyDown={(e) => {
                                if (e.key === "ArrowRight") {
                                  e.preventDefault();
                                  focusGridButton(rowIdx, colIdx + 1);
                                } else if (e.key === "ArrowLeft") {
                                  e.preventDefault();
                                  focusGridButton(rowIdx, colIdx - 1);
                                } else if (e.key === "ArrowDown") {
                                  e.preventDefault();
                                  focusGridButton(rowIdx + 1, colIdx);
                                } else if (e.key === "ArrowUp") {
                                  e.preventDefault();
                                  focusGridButton(rowIdx - 1, colIdx);
                                } else if (e.key === "Tab") {
                                  e.preventDefault();
                                  moveNextAfterCommit(rowIdx, colIdx, e.shiftKey ? -1 : 1, 0);
                                } else if (e.key === "Enter" && !isReadOnly) {
                                  e.preventDefault();
                                  startEditing(rowIdx, colIdx);
                                }
                              }}
                              title={isReadOnly ? undefined : td("tables.ext.clickToEdit")}
                              aria-label={`${field.name}: ${displayValue}`}
                              className={toneCn(
                                "tone-focus tone-touch-target flex min-h-[32px] min-w-0 flex-1 items-center gap-1.5 rounded-[var(--tone-radius-sm)] px-1 py-0.5 text-left sm:min-h-0",
                                !isReadOnly && "cursor-text hover:text-[var(--tone-ink)]",
                                (isNumericField || isFx) && "font-sans tone-tabular",
                                isCritical
                                  ? "font-semibold text-[var(--tone-danger-ink)]"
                                  : isWarning
                                    ? "font-semibold text-[var(--tone-warning-ink)]"
                                    : "text-[var(--tone-ink-secondary)]",
                              )}
                            >
                              {isFx && isCalculating ? (
                                <ToneBadge tone="info">{t("tables.calculating")}</ToneBadge>
                              ) : isSaving ? (
                                <ToneSpinner size="xs" />
                              ) : (
                                <span className="truncate">{displayValue}</span>
                              )}
                            </button>

                            {(hasSource || anomaly) && (
                              <ToneTooltip
                                content={
                                  hasSource
                                    ? `${t("tables.openBboxPreview")}: ${sourcePath || source?.source_uri || source?.file_id || ""}${source?.page ? ` (p.${source.page})` : ""}`
                                    : anomalyInfo.reason || t("tables.exceptionFlag")
                                }
                              >
                                <ToneButton
                                  type="button"
                                  variant="ghost"
                                  size="xs"
                                  aria-label={
                                    hasSource
                                      ? `${field.name}: ${sourcePath || t("tables.sourceBadge")}`
                                      : `${field.name}: ${anomalyInfo.reason || t("tables.exceptionFlag")}`
                                  }
                                  onClick={() => {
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
                                    "tone-tabular tone-touch-target h-6 shrink-0 gap-1 px-1.5 font-sans text-[length:var(--tone-text-xs)]",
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
                        </ToneContextMenu>
                      )}
                    </ToneTableCell>
                  );
                })}
              </ToneTableRow>
            );
          })}

          {bottomSpacerHeight > 0 && (
            <tr aria-hidden="true">
              <td
                colSpan={fields.length + 1}
                style={{ height: `${bottomSpacerHeight}px`, padding: 0 }}
              />
            </tr>
          )}
        </ToneTableBody>
      </ToneTable>

      {records.length === 0 && (
        <div className="p-8">
          <ToneEmptyState
            compact
            illustration="empty"
            title={
              hasSearchQuery
                ? td("tables.ext.noSearchMatches")
                : anomalyFilter !== "all"
                  ? t("tables.noMatchingAnomalies")
                  : t("vault.sheetEmpty")
            }
            action={
              hasSearchQuery && onClearSearch ? (
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <ToneButton variant="secondary" size="sm" onClick={onClearSearch}>
                    {td("tables.ext.clearSearch")}
                  </ToneButton>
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
                <ToneButton variant="secondary" size="sm" onClick={onQuickAddRow}>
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
    </div>
  );
}

import { AlertTriangle, ExternalLink, LocateFixed, Sparkles } from "lucide-react";
import { memo, type MutableRefObject } from "react";

import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { ToneInput } from "@/components/ui/input";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneSpinner } from "@/components/ui/spinner";
import { ToneSwitch } from "@/components/ui/switch";
import { ToneTableCell } from "@/components/ui/table";
import { ToneTooltip } from "@/components/ui/tooltip";
import { useI18n } from "@/lib/i18n";
import {
  type AnomalyLevel,
  type GridSelectionRange,
  type TableRowDensity,
  classifyCellAnomaly,
  getRecordFieldValue,
  hasSourceAnchor,
  resolveInlineEditKeyAction,
} from "@/lib/tables-ux";
import { toneCn } from "@/lib/tone-cn";
import type { CellSource, TableField, TableRecord } from "@/types";
import { InlineSelectCellPopover, TableCellDisplay } from "./table-cells";
import {
  extractFriendlySourceName,
  formatCellValue,
  isFormulaField,
  isMultiSelectField,
  isNumericFieldType,
  isSingleSelectField,
  normalizeCellSource,
} from "./table-format";
import { isCellReadOnly, isMultiCellRange } from "./table-grid-utils";

export interface TablesGridCellProps {
  record: TableRecord;
  field: TableField;
  rowIdx: number;
  colIdx: number;
  isSelected: boolean;
  isCalculating: boolean;
  isEditing: boolean;
  editingDraft: string;
  isSaving: boolean;
  isAiRunning?: boolean;
  isFocused: boolean;
  inSelection: boolean;
  isFrozenCol: boolean;
  rowDensity: TableRowDensity;
  selectionRange: GridSelectionRange | null;
  relationLabels?: ReadonlyMap<string, string>;
  isComposingRef: MutableRefObject<boolean>;
  lastCompositionEndAtRef: MutableRefObject<number>;
  skipNextBlurCommitRef: MutableRefObject<boolean>;
  onChangeEditingDraft: (nextDraft: string) => void;
  onCancelEditing: () => void;
  onSetFocusedCell: (rowIdx: number, colIdx: number) => void;
  onFocusGridCell: (rowIdx: number, colIdx: number, extendSelection?: boolean) => void;
  onStartEditing: (rowIdx: number, colIdx: number, initialDraftOverride?: string) => void;
  onMoveNextAfterCommit: (
    rowIdx: number,
    colIdx: number,
    deltaCol: number,
    deltaRow: number,
  ) => void;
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
  onClearRange?: (range: GridSelectionRange) => Promise<void>;
  onToggleCheckbox: (record: TableRecord, field: TableField, next: boolean) => Promise<void>;
  onOpenSourceInspector: (params: {
    rowLabel: string;
    fieldName: string;
    displayValue: string;
    source: CellSource;
    anomalyLevel: AnomalyLevel;
    anomalyReason?: string;
  }) => void;
  onOpenDiffSheetForException: () => void;
  onRunAiCell?: (record: TableRecord, field: TableField) => Promise<void>;
}

export const TablesGridCell = memo(function TablesGridCell({
  record,
  field,
  rowIdx,
  colIdx,
  isSelected,
  isCalculating,
  isEditing,
  editingDraft,
  isSaving,
  isAiRunning = false,
  isFocused,
  inSelection,
  isFrozenCol,
  rowDensity,
  selectionRange,
  relationLabels,
  isComposingRef,
  lastCompositionEndAtRef,
  skipNextBlurCommitRef,
  onChangeEditingDraft,
  onCancelEditing,
  onSetFocusedCell,
  onFocusGridCell,
  onStartEditing,
  onMoveNextAfterCommit,
  onCommitCell,
  onCommitMultiSelect,
  onClearRange,
  onToggleCheckbox,
  onOpenSourceInspector,
  onOpenDiffSheetForException,
  onRunAiCell,
}: TablesGridCellProps) {
  const { locale, t } = useI18n();

  const value = getRecordFieldValue(record, field);
  const isFx = isFormulaField(field);
  const isReadOnly = isCellReadOnly(field, record);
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
              onCancelEditing();
              onFocusGridCell(rowIdx, colIdx);
            }
          }}
          onCommitSingle={(nextVal) => {
            onCancelEditing();
            void onCommitCell(record, field, nextVal);
            onFocusGridCell(rowIdx, colIdx);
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
            field.type === "date" ? "date" : field.type === "datetime" ? "datetime-local" : "text"
          }
          inputMode={isNumericField ? "decimal" : undefined}
          className={toneCn("h-7 px-1.5", isNumericField && "tone-tabular text-right")}
          value={editingDraft}
          onCompositionStart={() => {
            isComposingRef.current = true;
          }}
          onCompositionEnd={(e) => {
            isComposingRef.current = false;
            lastCompositionEndAtRef.current = Date.now();
            onChangeEditingDraft(e.currentTarget.value);
          }}
          onChange={(e) => onChangeEditingDraft(e.target.value)}
          onBlur={(e) => {
            if (skipNextBlurCommitRef.current) {
              skipNextBlurCommitRef.current = false;
              return;
            }
            const val = e.currentTarget.value;
            isComposingRef.current = false;
            onCancelEditing();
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
              onCancelEditing();
              void onCommitCell(record, field, val);
              onMoveNextAfterCommit(rowIdx, colIdx, e.shiftKey ? -1 : 1, 0);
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
              onCancelEditing();
              void onCommitCell(record, field, val);
              onMoveNextAfterCommit(rowIdx, colIdx, 0, 1);
            } else if (action === "cancel") {
              e.preventDefault();
              skipNextBlurCommitRef.current = true;
              isComposingRef.current = false;
              onCancelEditing();
              onFocusGridCell(rowIdx, colIdx);
            }
          }}
        />
      ) : field.type === "checkbox" ? (
        <div
          data-grid-cell={`${rowIdx}:${colIdx}`}
          tabIndex={0}
          onClick={(e) => {
            onFocusGridCell(rowIdx, colIdx, e.shiftKey);
          }}
          onFocus={() => onSetFocusedCell(rowIdx, colIdx)}
          onKeyDown={(e) => {
            if (e.key === "ArrowRight") {
              e.preventDefault();
              onFocusGridCell(rowIdx, colIdx + 1, e.shiftKey);
            } else if (e.key === "ArrowLeft") {
              e.preventDefault();
              onFocusGridCell(rowIdx, colIdx - 1, e.shiftKey);
            } else if (e.key === "ArrowDown") {
              e.preventDefault();
              onFocusGridCell(rowIdx + 1, colIdx, e.shiftKey);
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              onFocusGridCell(rowIdx - 1, colIdx, e.shiftKey);
            } else if (e.key === "Tab") {
              e.preventDefault();
              onMoveNextAfterCommit(rowIdx, colIdx, e.shiftKey ? -1 : 1, 0);
            } else if (
              (e.key === " " || e.key === "Enter") &&
              !e.nativeEvent.isComposing &&
              e.keyCode !== 229 &&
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
            onCheckedChange={(checked) => void onToggleCheckbox(record, field, checked)}
            aria-label={field.name}
          />
        </div>
      ) : (
        <div className="flex min-w-0 items-center justify-between gap-1">
          <div
            role="gridcell"
            tabIndex={0}
            data-grid-cell={`${rowIdx}:${colIdx}`}
            onFocus={() => onSetFocusedCell(rowIdx, colIdx)}
            onClick={(e) => {
              if (e.shiftKey) {
                onFocusGridCell(rowIdx, colIdx, true);
                return;
              }
              if (isFocused && !isReadOnly) {
                onStartEditing(rowIdx, colIdx);
              } else {
                onFocusGridCell(rowIdx, colIdx, false);
              }
            }}
            onDoubleClick={() => {
              if (!isReadOnly) onStartEditing(rowIdx, colIdx);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "ArrowRight") {
                e.preventDefault();
                onFocusGridCell(rowIdx, colIdx + 1, e.shiftKey);
              } else if (e.key === "ArrowLeft") {
                e.preventDefault();
                onFocusGridCell(rowIdx, colIdx - 1, e.shiftKey);
              } else if (e.key === "ArrowDown") {
                e.preventDefault();
                onFocusGridCell(rowIdx + 1, colIdx, e.shiftKey);
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                onFocusGridCell(rowIdx - 1, colIdx, e.shiftKey);
              } else if (e.key === "Tab") {
                e.preventDefault();
                onMoveNextAfterCommit(rowIdx, colIdx, e.shiftKey ? -1 : 1, 0);
              } else if ((e.key === "Enter" || e.key === "F2") && !isReadOnly) {
                e.preventDefault();
                onStartEditing(rowIdx, colIdx);
              } else if (
                e.key === " " &&
                !isReadOnly &&
                (isSingleSelectField(field) || isMultiSelectField(field))
              ) {
                e.preventDefault();
                onStartEditing(rowIdx, colIdx);
              } else if ((e.key === "Delete" || e.key === "Backspace") && !isReadOnly) {
                e.preventDefault();
                if (isMultiCellRange(selectionRange) && selectionRange && onClearRange) {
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
                  onStartEditing(rowIdx, colIdx, "");
                } else if (e.key.length === 1) {
                  e.preventDefault();
                  onStartEditing(rowIdx, colIdx, e.key);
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
            {isAiRunning ? (
              <span
                data-testid={`ai-cell-loading-${record.id}-${field.field_key}`}
                aria-busy="true"
                className="flex w-full items-center gap-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-info-ink)]"
              >
                <ToneSpinner size="xs" />
                <ToneSkeleton className="h-3.5 flex-1" />
              </span>
            ) : isFx && isCalculating ? (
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

          {field.type === "ai" && onRunAiCell && !record.locked && !isAiRunning && (
            <ToneTooltip content={t("tables.aiFill.recalcCell")}>
              <ToneButton
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={`${t("tables.aiFill.recalcCell")} ${field.name} #${record.auto_number}`}
                onClick={(e) => {
                  e.stopPropagation();
                  void onRunAiCell(record, field);
                }}
                className="h-6 w-6 shrink-0 text-[var(--tone-info-ink)]"
              >
                <Sparkles size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </ToneButton>
            </ToneTooltip>
          )}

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
                  <AlertTriangle size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                ) : source?.bbox && source.bbox.length >= 4 ? (
                  <LocateFixed size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                ) : (
                  <ExternalLink size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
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
  );
});

TablesGridCell.displayName = "TablesGridCell";

import { Calculator, Copy, Eye, Link2, Plus, Trash2 } from "lucide-react";
import { Fragment, useMemo } from "react";

import { ToneButton } from "@/components/ui/button";
import { ToneDropdownMenu, type ToneDropdownMenuItem } from "@/components/ui/dropdown-menu";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { ToneTableCell, ToneTableFooter, ToneTableRow } from "@/components/ui/table";
import {
  SearchRadarIllustration,
  TablesMatrixIllustration,
} from "@/components/visuals/WorkspaceIllustrations";
import { type TableColumnSummary, useDataT } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import type { AnomalyFilterMode, ColumnSummaryFn } from "@/lib/tables-ux";
import { toneCn } from "@/lib/tone-cn";
import type { TableRecord } from "@/types";
import {
  type ColumnVirtualWindow,
  type GridColumnEntry,
  type GridSummaryLabels,
  clampContextMenuPosition,
  formatSummaryDisplay,
  getDefaultSummaryFn,
  isNumericSummaryCapable,
} from "./table-grid-utils";

export interface DelegatedContextMenuState {
  x: number;
  y: number;
  record: TableRecord;
}

export interface TablesGridSummaryFooterProps {
  columnWindow: ColumnVirtualWindow;
  renderedColumns: ReadonlyArray<GridColumnEntry>;
  freezePrimary: boolean;
  summaries: Readonly<Record<string, ColumnSummaryFn>>;
  effectiveSummaries: ReadonlyMap<string, TableColumnSummary>;
  sampleRecord: TableRecord | undefined;
  isServerSummaryScope: boolean;
  hasQuickAddCol: boolean;
  onChangeColumnSummary?: (fieldKey: string, fn: ColumnSummaryFn) => void;
}

export function TablesGridSummaryFooter({
  columnWindow,
  renderedColumns,
  freezePrimary,
  summaries,
  effectiveSummaries,
  sampleRecord,
  isServerSummaryScope,
  hasQuickAddCol,
  onChangeColumnSummary,
}: TablesGridSummaryFooterProps) {
  const { locale, toneLocale } = useI18n();
  const td = useDataT();

  const summaryLabels = useMemo<GridSummaryLabels>(
    () => ({
      count: td("tables.ext.summaryCount"),
      nonEmpty: td("tables.ext.summaryNonEmpty"),
      empty: td("tables.ext.summaryEmpty"),
      filledPct: td("tables.ext.summaryFilledPct"),
      sum: td("tables.ext.summarySum"),
      avg: td("tables.ext.summaryAvg"),
      min: td("tables.ext.summaryMin"),
      max: td("tables.ext.summaryMax"),
    }),
    [td],
  );

  return (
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
          const formatted = formatSummaryDisplay(
            field,
            activeFn,
            summaryData,
            sampleRecord,
            locale,
            summaryLabels,
          );
          const numericCapable = isNumericSummaryCapable(field);

          const summaryMenuItems: ToneDropdownMenuItem[] = [
            {
              id: "sum-none",
              label: td("tables.ext.summaryNone"),
              onSelect: () => onChangeColumnSummary?.(field.field_key, "none"),
            },
            {
              id: "sum-count",
              label: summaryLabels.count,
              onSelect: () => onChangeColumnSummary?.(field.field_key, "count"),
            },
            {
              id: "sum-non-empty",
              label: summaryLabels.nonEmpty,
              onSelect: () => onChangeColumnSummary?.(field.field_key, "non_empty"),
            },
            {
              id: "sum-empty",
              label: summaryLabels.empty,
              onSelect: () => onChangeColumnSummary?.(field.field_key, "empty"),
            },
            {
              id: "sum-filled-pct",
              label: summaryLabels.filledPct,
              onSelect: () => onChangeColumnSummary?.(field.field_key, "percent_filled"),
            },
            ...(numericCapable
              ? [
                  { type: "separator" as const },
                  {
                    id: "sum-sum",
                    label: summaryLabels.sum,
                    onSelect: () => onChangeColumnSummary?.(field.field_key, "sum"),
                  },
                  {
                    id: "sum-avg",
                    label: summaryLabels.avg,
                    onSelect: () => onChangeColumnSummary?.(field.field_key, "avg"),
                  },
                  {
                    id: "sum-min",
                    label: summaryLabels.min,
                    onSelect: () => onChangeColumnSummary?.(field.field_key, "min"),
                  },
                  {
                    id: "sum-max",
                    label: summaryLabels.max,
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
                        numericCapable ? "justify-end text-right" : "justify-between text-left",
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
          <ToneTableCell className="border-r-0 bg-[var(--tone-bg-subtle)] p-0" aria-hidden="true" />
        )}

        {hasQuickAddCol && (
          <ToneTableCell className="bg-[var(--tone-bg-subtle)] p-0" aria-hidden="true" />
        )}
      </ToneTableRow>
    </ToneTableFooter>
  );
}

export interface TablesGridEmptyStateProps {
  hasSearchQuery: boolean;
  hasActiveFilters: boolean;
  anomalyFilter: AnomalyFilterMode;
  onClearSearch?: () => void;
  onClearFilters?: () => void;
  onResetAnomalyFilter: () => void;
  onQuickAddRow: () => void;
}

export function TablesGridEmptyState({
  hasSearchQuery,
  hasActiveFilters,
  anomalyFilter,
  onClearSearch,
  onClearFilters,
  onResetAnomalyFilter,
  onQuickAddRow,
}: TablesGridEmptyStateProps) {
  const { t } = useI18n();
  const td = useDataT();

  return (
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
            <ToneButton variant="secondary" size="sm" onClick={onQuickAddRow}>
              <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("tables.newRow")}
            </ToneButton>
          )
        }
      />
    </div>
  );
}

export interface TablesGridRowContextMenuProps {
  menu: DelegatedContextMenuState;
  onClose: () => void;
  onOpenRecordDetail: (record: TableRecord) => void;
  onDuplicateRecord?: (record: TableRecord) => void;
  onCopyRecordRef?: (record: TableRecord) => void;
  onDeleteRecord?: (record: TableRecord) => void;
}

export function TablesGridRowContextMenu({
  menu,
  onClose,
  onOpenRecordDetail,
  onDuplicateRecord,
  onCopyRecordRef,
  onDeleteRecord,
}: TablesGridRowContextMenuProps) {
  const td = useDataT();
  const pos = clampContextMenuPosition(
    menu.x,
    menu.y,
    typeof window !== "undefined" ? window.innerWidth : 1280,
    typeof window !== "undefined" ? window.innerHeight : 800,
  );

  return (
    <div
      role="menu"
      aria-label={`#${menu.record.auto_number}`}
      onPointerDown={(e) => e.stopPropagation()}
      style={{
        position: "fixed",
        left: `${pos.left}px`,
        top: `${pos.top}px`,
      }}
      className="z-50 min-w-[180px] rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-popover)] p-1 shadow-[var(--tone-shadow-lg)]"
    >
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          const target = menu.record;
          onClose();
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
            const target = menu.record;
            onClose();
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
            const target = menu.record;
            onClose();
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
            disabled={Boolean(menu.record.locked)}
            onClick={() => {
              const target = menu.record;
              onClose();
              onDeleteRecord(target);
            }}
            className="tone-focus flex w-full cursor-pointer items-center gap-2 rounded-[var(--tone-radius-sm)] px-2.5 py-1.5 text-left text-[length:var(--tone-text-sm)] text-[var(--tone-danger-ink)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-danger-soft)] disabled:cursor-not-allowed disabled:opacity-45"
          >
            <Trash2 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            <span>{td("tables.ext.deleteRow")}</span>
          </button>
        </>
      )}
    </div>
  );
}

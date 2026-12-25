import {
  ArrowDown,
  ArrowUp,
  Cpu,
  EyeOff,
  FunctionSquare,
  Lock,
  MoreHorizontal,
  Pencil,
  Play,
  Sparkles,
  Trash2,
} from "lucide-react";
import { Fragment, type PointerEvent as ReactPointerEvent } from "react";

import { ToneButton } from "@/components/ui/button";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneDropdownMenu, type ToneDropdownMenuItem } from "@/components/ui/dropdown-menu";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { ToneTableHead, ToneTableHeader, ToneTableRow } from "@/components/ui/table";
import { ToneTooltip } from "@/components/ui/tooltip";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import type { TableField, TableFieldType } from "@/types";
import { getFormulaExpr, isFormulaField, isNumericFieldType } from "./table-format";
import {
  type ColumnVirtualWindow,
  type GridColumnEntry,
  type TableSortState,
  computeNextSortState,
} from "./table-grid-utils";
import { QuickAddFieldPopover } from "./TableToolbarPopovers";

export interface TablesGridHeaderProps {
  fieldsCount: number;
  columnWindow: ColumnVirtualWindow;
  renderedColumns: ReadonlyArray<GridColumnEntry>;
  allSelected: boolean;
  sortState: TableSortState | null;
  freezePrimary: boolean;
  resizingKey: string | null;
  canResizeColumns: boolean;
  onToggleSelectAll: (checked: boolean) => void;
  onChangeSort: (next: TableSortState | null) => void;
  onEditField: (field: TableField) => void;
  onHideField?: (fieldKey: string) => void;
  onDeleteField: (field: TableField) => void;
  onRunAiColumn?: (field: TableField, mode: "all" | "empty_only") => Promise<void> | void;
  onStartColumnResize: (e: ReactPointerEvent<HTMLDivElement>, field: TableField) => void;
  onAutoFitColumn: (field: TableField) => void;
  onQuickCreateField?: (payload: {
    field_key: string;
    name: string;
    type: TableFieldType;
    options: Record<string, unknown>;
    sensitive: boolean;
  }) => Promise<void>;
  onOpenAdvancedAddField?: () => void;
}

export function TablesGridHeader({
  fieldsCount,
  columnWindow,
  renderedColumns,
  allSelected,
  sortState,
  freezePrimary,
  resizingKey,
  canResizeColumns,
  onToggleSelectAll,
  onChangeSort,
  onEditField,
  onHideField,
  onDeleteField,
  onRunAiColumn,
  onStartColumnResize,
  onAutoFitColumn,
  onQuickCreateField,
  onOpenAdvancedAddField,
}: TablesGridHeaderProps) {
  const { toneLocale, t } = useI18n();

  return (
    <ToneTableHeader className="z-30">
      <ToneTableRow className="hover:bg-transparent">
        <ToneTableHead className="sticky left-0 z-30 w-[80px] min-w-[80px] max-w-[80px] border-r border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2.5 py-2 font-sans text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
          <div className="flex items-center gap-2">
            <ToneCheckbox
              size="sm"
              checked={allSelected}
              onCheckedChange={onToggleSelectAll}
              aria-label={t("tables.ext.selectAllRows")}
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
              label: t("tables.ext.sortAsc"),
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
              label: t("tables.ext.sortDesc"),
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
                    label: t("tables.ext.clearSort"),
                    onSelect: () => onChangeSort(null),
                  },
                ]
              : []),
            ...(field.type === "ai" && onRunAiColumn
              ? [
                  { type: "separator" as const },
                  {
                    id: "ai-run-all",
                    label: t("tables.aiFill.runAllRows"),
                    icon: (
                      <Play
                        className="h-3.5 w-3.5 text-[var(--tone-info-ink)]"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    ),
                    onSelect: () => void onRunAiColumn(field, "all"),
                  },
                  {
                    id: "ai-fill-empty",
                    label: t("tables.aiFill.fillEmptyRows"),
                    icon: (
                      <Sparkles
                        className="h-3.5 w-3.5 text-[var(--tone-info-ink)]"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    ),
                    onSelect: () => void onRunAiColumn(field, "empty_only"),
                  },
                ]
              : []),
            { type: "separator" },
            {
              id: "edit-field",
              label: t("tables.ext.editField"),
              icon: (
                <Pencil
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              ),
              onSelect: () => onEditField(field),
            },
            ...(onHideField && fieldsCount > 1
              ? [
                  {
                    id: "hide-field",
                    label: t("tables.ext.hideField"),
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
              label: t("tables.ext.deleteField"),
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
                    onClick={() => onChangeSort(computeNextSortState(sortState, field.field_key))}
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
                    {field.type === "ai" && (
                      <ToneTooltip content={t("tables.aiFill.sectionHeader")}>
                        <span className="inline-flex items-center text-[var(--tone-info-ink)]">
                          <Cpu
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        </span>
                      </ToneTooltip>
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
                        aria-label={t("tables.ext.columnMenu", { name: field.name })}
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
                {canResizeColumns && (
                  <div
                    role="separator"
                    aria-orientation="vertical"
                    aria-label={t("tables.ext.resizeColumn", { name: field.name })}
                    onPointerDown={(e) => onStartColumnResize(e, field)}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      onAutoFitColumn(field);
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
          <ToneTableHead aria-hidden="true" className="border-r-0 bg-[var(--tone-bg-subtle)] p-0" />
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
  );
}

import { AlertTriangle, ArrowRightLeft, Plus, Search, Sigma, X } from "lucide-react";
import { useMemo } from "react";

import { ToneButton } from "@/components/ui/button";
import { ToneDropdownMenu, type ToneDropdownMenuItem } from "@/components/ui/dropdown-menu";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneInputGroup, ToneInputGroupAddon } from "@/components/ui/input-group";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { useI18n } from "@/lib/i18n";
import type {
  ConditionalFormatRule,
  KanbanViewConfig,
  NormalizedTableViewConfig,
  TableFilterRule,
  TableRowDensity,
  TableSortRule,
} from "@/lib/tables-ux";
import { toneCn } from "@/lib/tone-cn";
import type { TableField } from "@/types";

import { isFormulaField, isSingleSelectField } from "./table-format";
import { ConditionalFormatPopover, GroupByPopover } from "./TableGridRulesPopovers";
import {
  DensityPopover,
  FieldsVisibilityPopover,
  FilterBuilderPopover,
  KanbanConfigPopover,
  SortBuilderPopover,
} from "./TableToolbarPopovers";
import type { ActiveTableViewMode } from "./TableViewBar";

export interface TablesActionStripProps {
  viewMode: ActiveTableViewMode;
  fields: TableField[];
  orderedFields: TableField[];
  viewConfig: NormalizedTableViewConfig;
  rowSearch: string;
  hasStagedBatch: boolean;
  recordAnomalyStats: {
    anomalyRows: number;
    criticalRows: number;
    warningRows: number;
  };
  onChangeFilters: (next: TableFilterRule[]) => void;
  onChangeConjunction: (next: "and" | "or") => void;
  onChangeSorts: (next: TableSortRule[]) => void;
  onChangeGroupBy?: (fieldKey: string | undefined) => void;
  onChangeConditionalRules?: (rules: ConditionalFormatRule[]) => void;
  onToggleShowSummaries?: (next: boolean) => void;
  onChangeHiddenFields: (next: string[]) => void;
  onMoveField: (fieldKey: string, delta: -1 | 1) => void;
  onChangeFreezePrimary: (next: boolean) => void;
  onChangeDensity: (next: TableRowDensity) => void;
  onChangeKanbanConfig: (patch: Partial<KanbanViewConfig>) => void;
  onChangeAnomalyFilter: (next: NormalizedTableViewConfig["anomaly_filter"]) => void;
  onChangeRowSearch: (q: string) => void;
  onQuickAddRow: () => void;
  onOpenTakeover?: () => void;
}

export function TablesActionStrip({
  viewMode,
  fields,
  orderedFields,
  viewConfig,
  rowSearch,
  hasStagedBatch,
  recordAnomalyStats,
  onChangeFilters,
  onChangeConjunction,
  onChangeSorts,
  onChangeGroupBy,
  onChangeConditionalRules,
  onToggleShowSummaries,
  onChangeHiddenFields,
  onMoveField,
  onChangeFreezePrimary,
  onChangeDensity,
  onChangeKanbanConfig,
  onChangeAnomalyFilter,
  onChangeRowSearch,
  onQuickAddRow,
  onOpenTakeover,
}: TablesActionStripProps) {
  const { toneLocale, t } = useI18n();

  const kanbanGroupFieldOptions = useMemo<ReadonlyArray<ToneSelectOption>>(() => {
    const candidates = fields.filter(
      (f) =>
        !isFormulaField(f) &&
        (isSingleSelectField(f) || f.type === "text" || f.type === "checkbox"),
    );
    return [
      { value: "__auto__", label: t("tables.ext.kanbanGroupBy") },
      ...candidates.map((f) => ({ value: f.field_key, label: f.name })),
    ];
  }, [fields, t]);

  const anomalyMenuItems = useMemo<ReadonlyArray<ToneDropdownMenuItem>>(
    () => [
      {
        id: "anom-all",
        label: t("tables.anomalyFilter.all"),
        onSelect: () => onChangeAnomalyFilter("all"),
      },
      {
        id: "anom-any",
        label: t("tables.anomalyFilter.anomalies", { count: recordAnomalyStats.anomalyRows }),
        onSelect: () => onChangeAnomalyFilter("anomalies"),
      },
      {
        id: "anom-critical",
        label: t("tables.anomalyFilter.critical", { count: recordAnomalyStats.criticalRows }),
        onSelect: () => onChangeAnomalyFilter("critical"),
      },
      {
        id: "anom-warning",
        label: t("tables.anomalyFilter.warning", { count: recordAnomalyStats.warningRows }),
        onSelect: () => onChangeAnomalyFilter("warning"),
      },
    ],
    [
      onChangeAnomalyFilter,
      recordAnomalyStats.anomalyRows,
      recordAnomalyStats.criticalRows,
      recordAnomalyStats.warningRows,
      t,
    ],
  );

  if (viewMode === "form") return null;

  return (
    <div className="flex min-w-0 max-w-full flex-wrap items-center justify-between gap-2">
      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1">
        <FilterBuilderPopover
          fields={fields}
          filters={viewConfig.filters}
          conjunction={viewConfig.filter_conjunction}
          onChangeFilters={onChangeFilters}
          onChangeConjunction={onChangeConjunction}
        />

        <SortBuilderPopover
          fields={fields}
          sorts={viewConfig.sorts}
          onChangeSorts={onChangeSorts}
        />

        {viewMode === "grid" && (
          <>
            {onChangeGroupBy && (
              <GroupByPopover
                fields={fields}
                groupBy={viewConfig.group_by}
                onChangeGroupBy={onChangeGroupBy}
              />
            )}
            {onChangeConditionalRules && (
              <ConditionalFormatPopover
                fields={fields}
                rules={viewConfig.conditional_rules ?? []}
                onChangeRules={onChangeConditionalRules}
              />
            )}
            <FieldsVisibilityPopover
              orderedFields={orderedFields}
              hiddenFields={viewConfig.hidden_fields}
              freezePrimary={viewConfig.freeze_primary}
              onChangeHiddenFields={onChangeHiddenFields}
              onMoveField={onMoveField}
              onChangeFreezePrimary={onChangeFreezePrimary}
            />
            <DensityPopover density={viewConfig.row_density} onChangeDensity={onChangeDensity} />
            {onToggleShowSummaries && (
              <ToneButton
                variant={viewConfig.show_summaries ? "secondary" : "ghost"}
                size="sm"
                aria-pressed={Boolean(viewConfig.show_summaries)}
                onClick={() => onToggleShowSummaries(!viewConfig.show_summaries)}
                className={toneCn(
                  "tone-touch-target h-8 gap-1.5 px-2.5 text-[length:var(--tone-text-xs)]",
                  viewConfig.show_summaries &&
                    "border-[var(--tone-border-strong)] text-[var(--tone-ink)]",
                )}
              >
                <Sigma className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                <span>{t("tables.summaryToggle")}</span>
              </ToneButton>
            )}
          </>
        )}

        {viewMode === "kanban" && (
          <>
            {kanbanGroupFieldOptions.length > 1 && (
              <div className="w-36">
                <ToneSelect
                  size="sm"
                  locale={toneLocale}
                  value={viewConfig.kanban.group_field ?? "__auto__"}
                  options={kanbanGroupFieldOptions}
                  aria-label={t("tables.ext.kanbanGroupBy")}
                  onValueChange={(val) =>
                    onChangeKanbanConfig({
                      group_field: val === "__auto__" ? undefined : val,
                    })
                  }
                />
              </div>
            )}
            <KanbanConfigPopover
              fields={fields}
              kanbanConfig={viewConfig.kanban}
              activeGroupFieldKey={viewConfig.kanban.group_field}
              onChangeKanbanConfig={onChangeKanbanConfig}
            />
          </>
        )}

        {(recordAnomalyStats.anomalyRows > 0 || viewConfig.anomaly_filter !== "all") && (
          <ToneDropdownMenu
            items={anomalyMenuItems}
            locale={toneLocale}
            align="start"
            trigger={
              <ToneButton
                variant={viewConfig.anomaly_filter !== "all" ? "secondary" : "ghost"}
                size="sm"
                className={toneCn(
                  "h-8 gap-1.5 px-2.5 text-[length:var(--tone-text-xs)]",
                  recordAnomalyStats.criticalRows > 0
                    ? "text-[var(--tone-danger-ink)]"
                    : "text-[var(--tone-warning-ink)]",
                )}
              >
                <AlertTriangle
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                <span className="tone-tabular">
                  {viewConfig.anomaly_filter === "all"
                    ? t("tables.ext.anomalyPill", {
                        count: recordAnomalyStats.anomalyRows,
                      })
                    : viewConfig.anomaly_filter === "critical"
                      ? t("tables.anomalyFilter.critical", {
                          count: recordAnomalyStats.criticalRows,
                        })
                      : viewConfig.anomaly_filter === "warning"
                        ? t("tables.anomalyFilter.warning", {
                            count: recordAnomalyStats.warningRows,
                          })
                        : t("tables.anomalyFilter.anomalies", {
                            count: recordAnomalyStats.anomalyRows,
                          })}
                </span>
              </ToneButton>
            }
          />
        )}
      </div>

      <div className="flex w-full min-w-0 items-center gap-2 sm:w-auto">
        <div className="min-w-0 flex-1 sm:w-48 sm:flex-none">
          <ToneInputGroup size="sm">
            <ToneInputGroupAddon align="inline-start">
              <Search className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            </ToneInputGroupAddon>
            <ToneInput
              size="sm"
              value={rowSearch}
              onChange={(e) => onChangeRowSearch(e.target.value)}
              placeholder={t("tables.ext.searchPlaceholder")}
              aria-label={t("tables.searchRows")}
            />
            {rowSearch && (
              <ToneInputGroupAddon align="inline-end" className="bg-transparent px-1">
                <ToneButton
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => onChangeRowSearch("")}
                  aria-label={t("common.close")}
                  className="h-6 w-6"
                >
                  <X className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                </ToneButton>
              </ToneInputGroupAddon>
            )}
          </ToneInputGroup>
        </div>

        {onOpenTakeover && (
          <ToneButton
            variant="secondary"
            size="sm"
            onClick={onOpenTakeover}
            data-action="feishu-takeover"
            className="shrink-0"
          >
            <ArrowRightLeft
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            <span className="hidden md:inline">{t("tables.takeover.openBtn")}</span>
          </ToneButton>
        )}

        <ToneButton
          variant={hasStagedBatch ? "secondary" : "primary"}
          size="sm"
          onClick={onQuickAddRow}
          className="shrink-0"
        >
          <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          {t("tables.newRow")}
        </ToneButton>
      </div>
    </div>
  );
}

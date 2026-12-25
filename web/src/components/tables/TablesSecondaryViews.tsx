import { Suspense, lazy, type Dispatch, type SetStateAction } from "react";

import { ToneSkeleton } from "@/components/ui/skeleton";
import { toneToast } from "@/components/ui/toaster";
import { type TableQueryFilter } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import type { NormalizedTableViewConfig } from "@/lib/tables-ux";
import type { TableField, TableRecord, TableSummary, TableView } from "@/types";
import type { ActiveTableViewMode } from "./TableViewBar";
import type { TableRecordsAndBatchesSlice } from "./useTableRecordsAndBatches";
import type { TablesSpaceAndViewsSlice } from "./useTablesSpaceAndViews";

const TablesKanban = lazy(() =>
  import("./TablesKanban").then((m) => ({ default: m.TablesKanban })),
);
const TablesCalendarView = lazy(() =>
  import("./TablesCalendarView").then((m) => ({ default: m.TablesCalendarView })),
);
const TablesGanttView = lazy(() =>
  import("./TablesGanttView").then((m) => ({ default: m.TablesGanttView })),
);
const TablesDashboardView = lazy(() =>
  import("./TablesDashboardView").then((m) => ({ default: m.TablesDashboardView })),
);
const TablesFormView = lazy(() =>
  import("./TablesFormView").then((m) => ({ default: m.TablesFormView })),
);

export interface TablesSecondaryViewsProps {
  viewMode: Exclude<ActiveTableViewMode, "grid" | "gallery">;
  selectedSpaceSlug: string;
  selectedTableId: string;
  tableDetail: TableSummary | null;
  orderedFields: TableField[];
  activeSavedView: TableView | null;
  viewConfig: NormalizedTableViewConfig;
  setViewConfig: Dispatch<SetStateAction<NormalizedTableViewConfig>>;
  setViewMode: Dispatch<SetStateAction<ActiveTableViewMode>>;
  setPage: Dispatch<SetStateAction<number>>;
  displayRecords: TableRecord[];
  totalRecords: number;
  debouncedSearch: string;
  serverFilters?: ReadonlyArray<TableQueryFilter>;
  hasAnyActiveFilter: boolean;
  loadingData: boolean;
  calendarCursor: { year: number; month: number };
  onChangeCalendarMonth: (year: number, month: number) => void;
  sv: TablesSpaceAndViewsSlice;
  rc: TableRecordsAndBatchesSlice;
  onOpenRecordDetail: (rec: TableRecord) => void;
  onCopyRecordRef: (rec: TableRecord) => void;
  onResetAllFilters: () => void;
  onOpenAddField: () => void;
  onFormSubmitted: () => void;
}

export function TablesSecondaryViews({
  viewMode,
  selectedSpaceSlug,
  selectedTableId,
  tableDetail,
  orderedFields,
  activeSavedView,
  viewConfig,
  setViewConfig,
  setViewMode,
  setPage,
  displayRecords,
  totalRecords,
  debouncedSearch,
  serverFilters,
  hasAnyActiveFilter,
  loadingData,
  calendarCursor,
  onChangeCalendarMonth,
  sv,
  rc,
  onOpenRecordDetail,
  onCopyRecordRef,
  onResetAllFilters,
  onOpenAddField,
  onFormSubmitted,
}: TablesSecondaryViewsProps) {
  const { t } = useI18n();
  const fallback = (
    <div className="space-y-3 py-6">
      <ToneSkeleton className="h-48 w-full" />
    </div>
  );

  if (viewMode === "kanban") {
    return (
      <Suspense fallback={fallback}>
        <TablesKanban
          tableId={selectedTableId}
          fields={orderedFields}
          records={displayRecords}
          totalRecords={totalRecords}
          maxLimit={500}
          hasActiveFilters={hasAnyActiveFilter}
          search={debouncedSearch}
          serverFilters={serverFilters}
          filterConjunction={viewConfig.filter_conjunction}
          preferredGroupFieldKey={viewConfig.kanban.group_field}
          kanbanConfig={viewConfig.kanban}
          onChangeKanbanConfig={(patch) =>
            setViewConfig((prev) => ({ ...prev, kanban: { ...prev.kanban, ...patch } }))
          }
          onMoveCard={async (rec, groupField, nextLaneValue, nextLaneLabel) => {
            const ok = await rc.commitInlineCell(rec, groupField, nextLaneValue, {
              silentToast: true,
            });
            if (!ok) return false;
            toneToast.success(
              nextLaneLabel
                ? t("tables.ext.cardMovedToast", { lane: nextLaneLabel })
                : t("tables.cellSavedToast"),
            );
            return true;
          }}
          onAddCardInLane={async (groupField, laneValue, titleField, titleText) => {
            const preset: Record<string, unknown> = { [groupField.field_key]: laneValue };
            if (titleField && titleText?.trim()) preset[titleField.field_key] = titleText.trim();
            await rc.handleQuickAddRow(preset);
          }}
          onOpenRecordDetail={onOpenRecordDetail}
          onDuplicateRecord={(rec) => void rc.handleDuplicateRecord(rec)}
          onCopyRecordRef={onCopyRecordRef}
          onDeleteRecord={(rec) => rc.setPendingDeleteRecord(rec)}
          onResetFilters={onResetAllFilters}
          onQuickAddRow={() => void rc.handleQuickAddRow()}
        />
      </Suspense>
    );
  }

  if (viewMode === "calendar") {
    return (
      <Suspense fallback={fallback}>
        <TablesCalendarView
          fields={orderedFields}
          records={displayRecords}
          totalRecords={totalRecords}
          maxLimit={500}
          hasActiveFilters={hasAnyActiveFilter}
          loading={loadingData}
          viewYear={calendarCursor.year}
          viewMonth={calendarCursor.month}
          onViewMonthChange={onChangeCalendarMonth}
          calendarConfig={viewConfig.calendar}
          onChangeCalendarConfig={(patch) =>
            setViewConfig((prev) => ({ ...prev, calendar: { ...prev.calendar, ...patch } }))
          }
          onOpenRecordDetail={onOpenRecordDetail}
          onCreateRecordOnDate={async (dateField, dateValue) => {
            await rc.handleQuickAddRow({ [dateField.field_key]: dateValue });
          }}
          onRescheduleRecord={rc.handleRescheduleRecord}
          onAddDateField={onOpenAddField}
          onResetFilters={onResetAllFilters}
        />
      </Suspense>
    );
  }

  if (viewMode === "gantt") {
    return (
      <Suspense fallback={fallback}>
        <TablesGanttView
          fields={orderedFields}
          records={displayRecords}
          hasActiveFilters={hasAnyActiveFilter}
          ganttConfig={viewConfig.gantt}
          onChangeGanttConfig={(patch) =>
            setViewConfig((prev) => ({ ...prev, gantt: { ...prev.gantt, ...patch } }))
          }
          onOpenRecordDetail={onOpenRecordDetail}
          onRescheduleRecord={rc.handleRescheduleRecord}
          onAddDateField={onOpenAddField}
          onResetFilters={onResetAllFilters}
        />
      </Suspense>
    );
  }

  if (viewMode === "dashboard") {
    return (
      <Suspense fallback={fallback}>
        <TablesDashboardView
          tableId={selectedTableId}
          tableName={tableDetail?.name || t("tables.title")}
          fields={orderedFields}
          records={displayRecords}
          totalRecords={totalRecords}
          search={debouncedSearch}
          serverFilters={serverFilters}
          filterConjunction={viewConfig.filter_conjunction}
          dashboardConfig={viewConfig.dashboard}
          onChangeDashboardConfig={(patch) =>
            setViewConfig((prev) => ({ ...prev, dashboard: { ...prev.dashboard, ...patch } }))
          }
          onDrillDownBucket={(fieldKey, value) => {
            setViewConfig((prev) => ({
              ...prev,
              filters: [
                ...prev.filters.filter((f) => f.field !== fieldKey),
                { id: `drill-${fieldKey}`, field: fieldKey, op: "eq", value },
              ],
            }));
            setViewMode("grid");
            setPage(1);
          }}
        />
      </Suspense>
    );
  }

  return (
    <Suspense fallback={fallback}>
      <TablesFormView
        spaceSlug={selectedSpaceSlug}
        tableId={selectedTableId}
        tableName={tableDetail?.name || t("tables.title")}
        tableDescription={tableDetail?.description}
        fields={orderedFields}
        activeView={activeSavedView}
        onSubmitted={onFormSubmitted}
        onOpenRecord={(rec) => {
          setViewMode("grid");
          onOpenRecordDetail(rec);
        }}
        onSaveFormConfig={sv.handleSaveFormConfig}
      />
    </Suspense>
  );
}

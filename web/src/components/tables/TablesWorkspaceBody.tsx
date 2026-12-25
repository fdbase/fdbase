import { Suspense, lazy, type Dispatch, type SetStateAction } from "react";

import { ToneCard } from "@/components/ui/card";
import { TonePagination } from "@/components/ui/pagination";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { toneToast } from "@/components/ui/toaster";
import { ToneTransitionPanel } from "@/components/ui/transition-panel";
import {
  type TableColumnSummary,
  type TableQueryFilter,
  type TableRecordSearchHit,
} from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import { buildFdbUri } from "@/lib/navigation";
import type { NormalizedTableViewConfig } from "@/lib/tables-ux";
import type { TableField, TableRecord, TableSummary, TableView } from "@/types";

import { TABLE_PAGE_SIZE } from "./table-diff-utils";
import { TablePluginSlotHost, useTablePluginViewSelection } from "./TablePluginSlotHost";
import { TablesActionStrip } from "./TablesActionStrip";
import { TablesRowSelectionBar } from "./TablesAiSelectionBar";
import type { TableSortState } from "./TablesGrid";
import { TablesHybridSearchBar } from "./TablesHybridSearchBar";
import { TablesRealtimeBanner } from "./TablesRealtimeBanner";
import { TablesSecondaryViews } from "./TablesSecondaryViews";
import { type ActiveTableViewMode, TableViewBar } from "./TableViewBar";
import type { TableAiColumnFillSlice } from "./useTableAiColumnFill";
import type { TableAiDiffBatchesSlice } from "./useTableAiDiffBatches";
import type { TableRealtimeSyncState } from "./useTableRealtimeSync";
import type { TableRecordsAndBatchesSlice } from "./useTableRecordsAndBatches";
import type { TableSchemaMutationsSlice } from "./useTableSchemaMutations";
import type { TablesSpaceAndViewsSlice } from "./useTablesSpaceAndViews";

const TablesVTableGrid = lazy(() =>
  import("./TablesVTableGrid").then((m) => ({ default: m.TablesVTableGrid })),
);
const TablesGalleryView = lazy(() =>
  import("./TablesGalleryView").then((m) => ({ default: m.TablesGalleryView })),
);

export interface TablesWorkspaceBodyProps {
  selectedSpaceSlug: string;
  selectedTableId: string;
  tableDetail: TableSummary | null;
  fields: TableField[];
  orderedFields: TableField[];
  visibleFields: TableField[];
  savedViews: TableView[];
  activeSavedViewId: string | null;
  setActiveSavedViewId: Dispatch<SetStateAction<string | null>>;
  activeSavedView: TableView | null;
  isViewDirty: boolean;
  viewMode: ActiveTableViewMode;
  setViewMode: Dispatch<SetStateAction<ActiveTableViewMode>>;
  viewConfig: NormalizedTableViewConfig;
  setViewConfig: Dispatch<SetStateAction<NormalizedTableViewConfig>>;
  primarySortState: TableSortState | null;
  records: TableRecord[];
  displayRecords: TableRecord[];
  totalRecords: number;
  hasMoreRecords?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
  page: number;
  setPage: Dispatch<SetStateAction<number>>;
  effectiveOffset: number;
  rowSearch: string;
  setRowSearch: Dispatch<SetStateAction<string>>;
  debouncedSearch: string;
  setDebouncedSearch: Dispatch<SetStateAction<string>>;
  hasActiveServerFilters: boolean;
  serverFilters?: ReadonlyArray<TableQueryFilter>;
  filterKey: string;
  loadingData: boolean;
  calendarCursor: { year: number; month: number };
  onChangeCalendarMonth: (year: number, month: number) => void;
  recordAnomalyStats: { anomalyRows: number; criticalRows: number; warningRows: number };
  selectedRowIds: Set<string>;
  setSelectedRowIds: Dispatch<SetStateAction<Set<string>>>;
  serverColumnSummaries: Record<string, TableColumnSummary> | undefined;
  realtimeSync?: TableRealtimeSyncState;
  hybridSearch?: { hits: ReadonlyArray<TableRecordSearchHit>; total: number };
  aiFill?: TableAiColumnFillSlice;
  sv: TablesSpaceAndViewsSlice;
  sm: TableSchemaMutationsSlice;
  rc: TableRecordsAndBatchesSlice;
  ai: TableAiDiffBatchesSlice;
  onRefreshTable?: () => void;
  onFormSubmitted: () => void;
}

export function TablesWorkspaceBody(props: TablesWorkspaceBodyProps) {
  const {
    selectedSpaceSlug,
    selectedTableId,
    tableDetail,
    visibleFields,
    viewMode,
    setViewMode,
    viewConfig,
    setViewConfig,
    records,
    displayRecords,
    totalRecords,
    page,
    setPage,
    debouncedSearch,
    setDebouncedSearch,
    hasActiveServerFilters,
    selectedRowIds,
    setSelectedRowIds,
    realtimeSync,
    aiFill,
    sv,
    sm,
    rc,
    ai,
  } = props;
  const { toneLocale, t } = useI18n();
  const { activePluginViewId, setActivePluginViewId } =
    useTablePluginViewSelection(selectedTableId);
  const openTakeover = () => ai.setTakeoverOpen(true);

  const openFieldEditor = (field: TableField | null) => {
    sm.setEditingField(field);
    sm.setFieldModalErr(null);
    sm.setFieldModalOpen(true);
  };
  const openRecordDetail = (rec: TableRecord) => {
    ai.setDetailError(null);
    ai.setDetailRecordId(rec.id);
  };
  const hasAnyActiveFilter =
    Boolean(debouncedSearch) || hasActiveServerFilters || viewConfig.anomaly_filter !== "all";
  const resetAllFilters = () => {
    props.setRowSearch("");
    setDebouncedSearch("");
    setViewConfig((prev) => ({ ...prev, filters: [], anomaly_filter: "all" }));
  };
  const lazyViewFallback = (
    <div className="space-y-3 py-6">
      <ToneSkeleton className="h-48 w-full" />
    </div>
  );
  const paginationFooter =
    totalRecords > TABLE_PAGE_SIZE ||
    Boolean(debouncedSearch) ||
    hasActiveServerFilters ||
    viewConfig.anomaly_filter !== "all" ? (
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <span className="tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
          {viewConfig.anomaly_filter !== "all"
            ? t("tables.ext.filteredRange", {
                visible: displayRecords.length,
                pageCount: records.length,
                total: totalRecords,
              })
            : t("tables.ext.pageRange", {
                start: totalRecords === 0 ? 0 : Math.min(totalRecords, props.effectiveOffset + 1),
                end: Math.min(totalRecords, props.effectiveOffset + records.length),
                total: totalRecords,
              })}
        </span>
        {totalRecords > TABLE_PAGE_SIZE && (
          <TonePagination
            page={page}
            pageCount={Math.max(1, Math.ceil(totalRecords / TABLE_PAGE_SIZE))}
            totalItems={totalRecords}
            onPageChange={setPage}
            locale={toneLocale}
          />
        )}
      </div>
    ) : null;
  const copyRecordRef = (rec: TableRecord) => {
    const uri = buildFdbUri({
      spaceSlug: selectedSpaceSlug,
      kind: "record",
      target: selectedTableId,
      subTarget: rec.id,
    });
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard
        .writeText(uri)
        .then(() => toneToast.success(t("vault.ext.copiedUri")));
    }
  };

  const builtinGridCard = (
    <ToneCard radius="lg" className="min-w-0 max-w-full overflow-hidden">
      <Suspense fallback={lazyViewFallback}>
        <TablesVTableGrid
          tableId={selectedTableId}
          spaceSlug={selectedSpaceSlug}
          fields={visibleFields}
          records={displayRecords}
          hasSearchQuery={Boolean(debouncedSearch)}
          hasActiveFilters={hasActiveServerFilters}
          resetScrollKey={`${selectedTableId}:${page}:${viewConfig.anomaly_filter}:${debouncedSearch}:${props.filterKey}`}
          anomalyFilter={viewConfig.anomaly_filter}
          sortState={props.primarySortState}
          groupBy={viewConfig.group_by}
          conditionalRules={viewConfig.conditional_rules}
          selectedRowIds={selectedRowIds}
          savingCellKey={rc.savingCellKey}
          rowDensity={viewConfig.row_density}
          freezePrimary={viewConfig.freeze_primary}
          columnWidths={viewConfig.column_widths}
          summaries={viewConfig.summaries}
          showSummaries={viewConfig.show_summaries}
          serverColumnSummaries={props.serverColumnSummaries}
          totalRecords={totalRecords}
          hasMoreRecords={props.hasMoreRecords ?? false}
          loadingMore={props.loadingMore ?? false}
          onLoadMore={props.onLoadMore}
          peers={realtimeSync?.peers}
          onChangeSort={(next) => {
            setViewConfig((prev) => ({
              ...prev,
              sorts: next ? [{ field: next.fieldKey, dir: next.dir }] : [],
            }));
            setPage(1);
          }}
          onChangeColumnWidth={sm.handleChangeColumnWidth}
          onChangeColumnSummary={sm.handleChangeColumnSummary}
          onHideField={(fieldKey) =>
            setViewConfig((prev) => ({
              ...prev,
              hidden_fields: Array.from(new Set([...prev.hidden_fields, fieldKey])),
            }))
          }
          onToggleSelectRow={(id, checked) =>
            setSelectedRowIds((prev) => {
              const next = new Set(prev);
              if (checked) next.add(id);
              else next.delete(id);
              return next;
            })
          }
          onToggleSelectAll={(checked) =>
            setSelectedRowIds(checked ? new Set(displayRecords.map((r) => r.id)) : new Set())
          }
          onCommitCell={rc.commitInlineCell}
          onCommitCellValue={rc.commitInlineCellValue}
          onCommitMultiSelect={rc.commitInlineMultiSelect}
          onPasteMatrix={rc.handlePasteMatrix}
          onClearRange={rc.handleClearRange}
          onToggleCheckbox={rc.handleToggleCheckbox}
          onOpenRecordDetail={openRecordDetail}
          onDuplicateRecord={(rec) => void rc.handleDuplicateRecord(rec)}
          onCopyRecordRef={copyRecordRef}
          onDeleteRecord={(rec) => rc.setPendingDeleteRecord(rec)}
          onOpenSourceInspector={ai.openSourceInspector}
          onOpenDiffSheetForException={() => {
            ai.setExceptionOnly(true);
            ai.setDiffSheetOpen(true);
          }}
          onEditField={(field) => openFieldEditor(field)}
          onDeleteField={(field) => sm.setPendingDeleteField(field)}
          onQuickCreateField={sm.handleCreateField}
          onOpenAdvancedAddField={() => openFieldEditor(null)}
          onResetAnomalyFilter={() => setViewConfig((prev) => ({ ...prev, anomaly_filter: "all" }))}
          onClearSearch={() => {
            props.setRowSearch("");
            setDebouncedSearch("");
          }}
          onClearFilters={() => {
            setViewConfig((prev) => ({ ...prev, filters: [] }));
            setPage(1);
          }}
          onQuickAddRow={() => rc.handleQuickAddRow()}
          onFocusedCellChange={realtimeSync?.reportFocusedCell}
          onActiveDraftChange={realtimeSync?.reportActiveDraft}
          aiRunningCells={aiFill?.aiRunningCells}
          onRunAiColumn={aiFill?.handleRunAiColumn}
          onRunAiSelection={aiFill?.handleRunAiSelection}
          onRunAiCell={aiFill?.handleRunAiCell}
        />
      </Suspense>
    </ToneCard>
  );

  return (
    <div className="space-y-2.5">
      <TableViewBar
        savedViews={props.savedViews}
        activeSavedViewId={props.activeSavedViewId}
        activePluginViewId={activePluginViewId}
        viewMode={viewMode}
        isDirty={props.isViewDirty}
        savingView={sv.savingView}
        onSelectSavedView={(view) => {
          setActivePluginViewId(null);
          sv.applySavedView(view, selectedTableId);
        }}
        onSelectBuiltInMode={(mode) => {
          setActivePluginViewId(null);
          props.setActiveSavedViewId(null);
          setViewMode(mode);
          setPage(1);
        }}
        onSelectPluginView={(contributionId) => {
          setActivePluginViewId(contributionId);
        }}
        onCreateView={sv.handleCreateView}
        onSaveCurrentView={sv.handleSaveCurrentView}
        onOpenSaveAsDialog={() => {
          sv.setNewViewName("");
          sv.setSaveViewOpen(true);
        }}
        onRenameView={sv.handleRenameView}
        onDuplicateView={sv.handleDuplicateView}
        onDeleteView={(view) => sv.setPendingDeleteView(view)}
      />

      <TablesRealtimeBanner fields={props.fields} realtimeSync={realtimeSync} />

      <TablePluginSlotHost
        slot="table.dataSource"
        context={{
          tableId: selectedTableId,
          spaceSlug: selectedSpaceSlug,
          tableDetail,
          onRefreshTable: props.onRefreshTable,
          onOpenTakeover: openTakeover,
        }}
      />

      <TablesActionStrip
        viewMode={viewMode}
        fields={props.fields}
        orderedFields={props.orderedFields}
        viewConfig={viewConfig}
        rowSearch={props.rowSearch}
        hasStagedBatch={Boolean(ai.stagedBatch)}
        recordAnomalyStats={props.recordAnomalyStats}
        onChangeFilters={(next) => {
          setViewConfig((prev) => ({ ...prev, filters: next }));
          setPage(1);
        }}
        onChangeConjunction={(next) => {
          setViewConfig((prev) => ({ ...prev, filter_conjunction: next }));
          setPage(1);
        }}
        onChangeSorts={(next) => {
          setViewConfig((prev) => ({ ...prev, sorts: next }));
          setPage(1);
        }}
        onChangeGroupBy={(fieldKey) => setViewConfig((prev) => ({ ...prev, group_by: fieldKey }))}
        onChangeConditionalRules={(rules) =>
          setViewConfig((prev) => ({ ...prev, conditional_rules: rules }))
        }
        onToggleShowSummaries={(next) =>
          setViewConfig((prev) => ({ ...prev, show_summaries: next }))
        }
        onChangeHiddenFields={(next) => setViewConfig((prev) => ({ ...prev, hidden_fields: next }))}
        onMoveField={sm.handleMoveField}
        onChangeFreezePrimary={(next) =>
          setViewConfig((prev) => ({ ...prev, freeze_primary: next }))
        }
        onChangeDensity={(next) => setViewConfig((prev) => ({ ...prev, row_density: next }))}
        onChangeKanbanConfig={(patch) =>
          setViewConfig((prev) => ({ ...prev, kanban: { ...prev.kanban, ...patch } }))
        }
        onChangeAnomalyFilter={(next) =>
          setViewConfig((prev) => ({ ...prev, anomaly_filter: next }))
        }
        onChangeRowSearch={(q) => {
          props.setRowSearch(q);
          setPage(1);
        }}
        onQuickAddRow={() => void rc.handleQuickAddRow()}
        onOpenTakeover={openTakeover}
      />

      {debouncedSearch && props.hybridSearch && props.hybridSearch.hits.length > 0 && (
        <TablesHybridSearchBar
          query={debouncedSearch}
          hits={props.hybridSearch.hits}
          total={props.hybridSearch.total}
          onSelectHitRecord={(recordId) => {
            ai.setDetailError(null);
            ai.setDetailRecordId(recordId);
          }}
        />
      )}

      {props.loadingData && !(viewMode === "calendar" && props.orderedFields.length > 0) ? (
        <div className="space-y-3 py-6">
          <ToneSkeleton className="h-8 w-full" />
          <ToneSkeleton variant="text" lines={6} />
        </div>
      ) : (
        <ToneTransitionPanel
          activeKey={activePluginViewId ? `plugin:${activePluginViewId}` : viewMode}
          direction={viewMode === "grid" ? -1 : viewMode === "form" ? 1 : 0}
        >
          {activePluginViewId ? (
            <TablePluginSlotHost
              slot="table.view"
              contributionId={activePluginViewId}
              context={{
                tableId: selectedTableId,
                spaceSlug: selectedSpaceSlug,
                tableDetail,
                fields: visibleFields,
                records: displayRecords,
                onOpenRecordDetail: openRecordDetail,
              }}
              fallback={builtinGridCard}
            />
          ) : viewMode === "grid" ? (
            <div
              className={
                selectedRowIds.size > 0
                  ? "min-w-0 max-w-full space-y-3 pb-16"
                  : "min-w-0 max-w-full space-y-3"
              }
            >
              {builtinGridCard}
            </div>
          ) : viewMode === "gallery" ? (
            <div className="min-w-0 max-w-full space-y-3">
              <Suspense fallback={lazyViewFallback}>
                <TablesGalleryView
                  spaceSlug={selectedSpaceSlug}
                  fields={props.orderedFields}
                  visibleFields={visibleFields}
                  records={displayRecords}
                  hasActiveFilters={hasAnyActiveFilter}
                  galleryConfig={viewConfig.gallery}
                  onChangeGalleryConfig={(patch) =>
                    setViewConfig((prev) => ({ ...prev, gallery: { ...prev.gallery, ...patch } }))
                  }
                  onOpenRecordDetail={openRecordDetail}
                  onDuplicateRecord={(rec) => void rc.handleDuplicateRecord(rec)}
                  onCopyRecordRef={copyRecordRef}
                  onDeleteRecord={(rec) => rc.setPendingDeleteRecord(rec)}
                  onResetFilters={resetAllFilters}
                  onQuickAddRow={() => rc.handleQuickAddRow()}
                />
              </Suspense>
              {paginationFooter}
            </div>
          ) : (
            <TablesSecondaryViews
              viewMode={viewMode}
              selectedSpaceSlug={selectedSpaceSlug}
              selectedTableId={selectedTableId}
              tableDetail={tableDetail}
              orderedFields={props.orderedFields}
              activeSavedView={props.activeSavedView}
              viewConfig={viewConfig}
              setViewConfig={setViewConfig}
              setViewMode={setViewMode}
              setPage={setPage}
              displayRecords={displayRecords}
              totalRecords={totalRecords}
              debouncedSearch={debouncedSearch}
              serverFilters={props.serverFilters}
              hasAnyActiveFilter={hasAnyActiveFilter}
              loadingData={props.loadingData}
              calendarCursor={props.calendarCursor}
              onChangeCalendarMonth={props.onChangeCalendarMonth}
              sv={sv}
              rc={rc}
              onOpenRecordDetail={openRecordDetail}
              onCopyRecordRef={copyRecordRef}
              onResetAllFilters={resetAllFilters}
              onOpenAddField={() => openFieldEditor(null)}
              onFormSubmitted={props.onFormSubmitted}
            />
          )}
        </ToneTransitionPanel>
      )}

      <TablesRowSelectionBar
        open={selectedRowIds.size > 0 && viewMode === "grid"}
        selectedRowIds={selectedRowIds}
        fields={props.fields}
        aiFill={aiFill}
        onClear={() => setSelectedRowIds(new Set())}
        onDuplicate={() => void rc.handleBulkDuplicateSelected()}
        onExportCsv={rc.handleExportSelectedCsv}
        onRequestDelete={() => rc.setBulkDeleteOpen(true)}
      />
    </div>
  );
}

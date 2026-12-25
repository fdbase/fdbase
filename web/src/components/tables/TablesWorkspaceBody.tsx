import { Copy, Download, Trash2 } from "lucide-react";
import { Suspense, lazy, type Dispatch, type SetStateAction } from "react";

import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneFloatingBar } from "@/components/ui/floating-bar";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { TonePagination } from "@/components/ui/pagination";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { toneToast } from "@/components/ui/toaster";
import { ToneTransitionPanel } from "@/components/ui/transition-panel";
import { type TableColumnSummary, type TableQueryFilter } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import { buildFdbUri } from "@/lib/navigation";
import type { NormalizedTableViewConfig } from "@/lib/tables-ux";
import type { TableField, TableRecord, TableSummary, TableView } from "@/types";

import { TABLE_PAGE_SIZE } from "./table-diff-utils";
import { TablesActionStrip } from "./TablesActionStrip";
import type { TableSortState } from "./TablesGrid";
import { TablesRealtimeBanner } from "./TablesRealtimeBanner";
import { TablesSecondaryViews } from "./TablesSecondaryViews";
import { type ActiveTableViewMode, TableViewBar } from "./TableViewBar";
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
  sv: TablesSpaceAndViewsSlice;
  sm: TableSchemaMutationsSlice;
  rc: TableRecordsAndBatchesSlice;
  ai: TableAiDiffBatchesSlice;
  onFormSubmitted: () => void;
}

export function TablesWorkspaceBody({
  selectedSpaceSlug,
  selectedTableId,
  tableDetail,
  fields,
  orderedFields,
  visibleFields,
  savedViews,
  activeSavedViewId,
  setActiveSavedViewId,
  activeSavedView,
  isViewDirty,
  viewMode,
  setViewMode,
  viewConfig,
  setViewConfig,
  primarySortState,
  records,
  displayRecords,
  totalRecords,
  hasMoreRecords = false,
  loadingMore = false,
  onLoadMore,
  page,
  setPage,
  effectiveOffset,
  rowSearch,
  setRowSearch,
  debouncedSearch,
  setDebouncedSearch,
  hasActiveServerFilters,
  serverFilters,
  filterKey,
  loadingData,
  calendarCursor,
  onChangeCalendarMonth,
  recordAnomalyStats,
  selectedRowIds,
  setSelectedRowIds,
  serverColumnSummaries,
  realtimeSync,
  sv,
  sm,
  rc,
  ai,
  onFormSubmitted,
}: TablesWorkspaceBodyProps) {
  const { toneLocale, t } = useI18n();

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
    setRowSearch("");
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
                start: totalRecords === 0 ? 0 : Math.min(totalRecords, effectiveOffset + 1),
                end: Math.min(totalRecords, effectiveOffset + records.length),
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
      void navigator.clipboard.writeText(uri).then(() => {
        toneToast.success(t("vault.ext.copiedUri"));
      });
    }
  };

  return (
    <div className="space-y-2.5">
      <TableViewBar
        savedViews={savedViews}
        activeSavedViewId={activeSavedViewId}
        viewMode={viewMode}
        isDirty={isViewDirty}
        savingView={sv.savingView}
        onSelectSavedView={(view) => sv.applySavedView(view, selectedTableId)}
        onSelectBuiltInMode={(mode) => {
          setActiveSavedViewId(null);
          setViewMode(mode);
          setPage(1);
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

      <TablesRealtimeBanner fields={fields} realtimeSync={realtimeSync} />

      <TablesActionStrip
        viewMode={viewMode}
        fields={fields}
        orderedFields={orderedFields}
        viewConfig={viewConfig}
        rowSearch={rowSearch}
        hasStagedBatch={Boolean(ai.stagedBatch)}
        recordAnomalyStats={recordAnomalyStats}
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
          setRowSearch(q);
          setPage(1);
        }}
        onQuickAddRow={() => void rc.handleQuickAddRow()}
      />

      {loadingData && !(viewMode === "calendar" && orderedFields.length > 0) ? (
        <div className="space-y-3 py-6">
          <ToneSkeleton className="h-8 w-full" />
          <ToneSkeleton variant="text" lines={6} />
        </div>
      ) : (
        <ToneTransitionPanel
          activeKey={viewMode}
          direction={viewMode === "grid" ? -1 : viewMode === "form" ? 1 : 0}
        >
          {viewMode === "grid" ? (
            <div
              className={
                selectedRowIds.size > 0
                  ? "min-w-0 max-w-full space-y-3 pb-16"
                  : "min-w-0 max-w-full space-y-3"
              }
            >
              <ToneCard radius="lg" className="min-w-0 max-w-full overflow-hidden">
                <Suspense fallback={lazyViewFallback}>
                  <TablesVTableGrid
                    tableId={selectedTableId}
                    spaceSlug={selectedSpaceSlug}
                    fields={visibleFields}
                    records={displayRecords}
                    hasSearchQuery={Boolean(debouncedSearch)}
                    hasActiveFilters={hasActiveServerFilters}
                    resetScrollKey={`${selectedTableId}:${page}:${viewConfig.anomaly_filter}:${debouncedSearch}:${filterKey}`}
                    anomalyFilter={viewConfig.anomaly_filter}
                    sortState={primarySortState}
                    groupBy={viewConfig.group_by}
                    conditionalRules={viewConfig.conditional_rules}
                    selectedRowIds={selectedRowIds}
                    savingCellKey={rc.savingCellKey}
                    rowDensity={viewConfig.row_density}
                    freezePrimary={viewConfig.freeze_primary}
                    columnWidths={viewConfig.column_widths}
                    summaries={viewConfig.summaries}
                    showSummaries={viewConfig.show_summaries}
                    serverColumnSummaries={serverColumnSummaries}
                    totalRecords={totalRecords}
                    hasMoreRecords={hasMoreRecords}
                    loadingMore={loadingMore}
                    onLoadMore={onLoadMore}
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
                      setSelectedRowIds(
                        checked ? new Set(displayRecords.map((r) => r.id)) : new Set(),
                      )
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
                    onResetAnomalyFilter={() =>
                      setViewConfig((prev) => ({ ...prev, anomaly_filter: "all" }))
                    }
                    onClearSearch={() => {
                      setRowSearch("");
                      setDebouncedSearch("");
                    }}
                    onClearFilters={() => {
                      setViewConfig((prev) => ({ ...prev, filters: [] }));
                      setPage(1);
                    }}
                    onQuickAddRow={() => rc.handleQuickAddRow()}
                    onFocusedCellChange={realtimeSync?.reportFocusedCell}
                    onActiveDraftChange={realtimeSync?.reportActiveDraft}
                  />
                </Suspense>
              </ToneCard>
            </div>
          ) : viewMode === "gallery" ? (
            <div className="min-w-0 max-w-full space-y-3">
              <Suspense fallback={lazyViewFallback}>
                <TablesGalleryView
                  spaceSlug={selectedSpaceSlug}
                  fields={orderedFields}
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
              orderedFields={orderedFields}
              activeSavedView={activeSavedView}
              viewConfig={viewConfig}
              setViewConfig={setViewConfig}
              setViewMode={setViewMode}
              setPage={setPage}
              displayRecords={displayRecords}
              totalRecords={totalRecords}
              debouncedSearch={debouncedSearch}
              serverFilters={serverFilters}
              hasAnyActiveFilter={hasAnyActiveFilter}
              loadingData={loadingData}
              calendarCursor={calendarCursor}
              onChangeCalendarMonth={onChangeCalendarMonth}
              sv={sv}
              rc={rc}
              onOpenRecordDetail={openRecordDetail}
              onCopyRecordRef={copyRecordRef}
              onResetAllFilters={resetAllFilters}
              onOpenAddField={() => openFieldEditor(null)}
              onFormSubmitted={onFormSubmitted}
            />
          )}
        </ToneTransitionPanel>
      )}

      <ToneFloatingBar
        open={selectedRowIds.size > 0 && viewMode === "grid"}
        position="fixed"
        locale={toneLocale}
        onClear={() => setSelectedRowIds(new Set())}
      >
        <span className="tone-tabular pr-1 font-medium text-[var(--tone-ink)]">
          {t("tables.ext.selectedCount", { count: selectedRowIds.size })}
        </span>
        <ToneButton
          variant="secondary"
          size="xs"
          onClick={() => void rc.handleBulkDuplicateSelected()}
        >
          <Copy className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          {t("tables.ext.bulkDuplicate")}
        </ToneButton>
        <ToneButton variant="secondary" size="xs" onClick={rc.handleExportSelectedCsv}>
          <Download className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          {t("tables.ext.exportSelectedCsv")}
        </ToneButton>
        <ToneButton variant="destructive" size="xs" onClick={() => rc.setBulkDeleteOpen(true)}>
          <Trash2 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          {t("tables.ext.bulkDelete")}
        </ToneButton>
      </ToneFloatingBar>
    </div>
  );
}

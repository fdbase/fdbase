/**
 * TablesView — Modular `core.tables` 5-View Data Workbench
 * (Grid / Kanban / Gallery / Calendar / Dashboard) with Row-as-Page 3-Mode Viewer.
 *
 * All view renderers, in-cell popovers, modals, cross-platform wire contracts, and
 * cached formula/rollup evaluation live in cohesive modules under `./tables/`.
 */
import { cleanup, effect, type JSX, View } from "nsh";
import { resolvedLocale, t } from "../lib/i18n";
import { activeSpaceId, dataRefreshTick, newItemRequest } from "../lib/store";
import type { TableRecord } from "../lib/types";
import { ToneEmpty } from "../ui";
import {
  type ChromeBreadcrumb,
  type PageChromeMeta,
  WorkspacePageChrome,
} from "./workspace/chrome/WorkspacePageChrome";
import { TableDialogsOverlay, TableRowPageOverlay } from "./tables/TableCanvasOverlays";
import { createTableCanvasState } from "./tables/tableCanvasState";
import { createTableCrudActions } from "./tables/tableCrudActions";
import {
  createTableDataLoader,
  deleteTableSessionCache,
  writeTableSessionCache,
} from "./tables/tableDataLoader";
import { createTableDerivedState } from "./tables/tableDerivedState";
import { createTableExportActions } from "./tables/tableExportActions";
import {
  createTableFeishuActions,
  createTableRecordPatcher,
} from "./tables/tableFeishuActions";
import { createTableFieldActions } from "./tables/tableFieldActions";
import { TableFilterSortBar } from "./tables/TableFilterSortBar";
import {
  restoreAllHiddenColumns,
  toggleColumnVisibility,
  toggleFrozenColumn,
} from "./tables/tableGridHelpers";
import { createTableGridInteraction } from "./tables/tableGridInteraction";
import { TableGridView } from "./tables/TableGridView";
import { TableHeaderBar } from "./tables/TableHeaderBar";
import { TableSecondaryViews } from "./tables/TableSecondaryViews";
import { createRelationLinkOpener } from "./tables/tableRelationLink";
import { createTableRowDrawerActions } from "./tables/tableRowDrawerActions";
import { createTableSavedViewActions } from "./tables/tableSavedViewActions";
import { TablesSidebar } from "./tables/TablesSidebar";
import { createTableStoragePrefs } from "./tables/tableStoragePrefs";

export interface TableCanvasProps {
  hideSidebar?: boolean;
  tableId?: string | null;
  onSelectTableId?: (tableId: string) => void;
  nodeMeta?: PageChromeMeta | null;
  externalBreadcrumbs?: ChromeBreadcrumb[] | null;
  onExternalBreadcrumbPress?: (id: string) => void;
  /** Fires whenever icon, cover, cover position, or pin state changes. */
  onUpdateNodeMeta?: (patch: { icon?: string | null; cover_url?: string | null; cover_position?: number; is_pinned?: boolean }) => void;
  canNavigateBack?: boolean;
  canNavigateForward?: boolean;
  onNavigateBack?: () => void;
  onNavigateForward?: () => void;
  onDuplicateTable?: () => void;
  onDeleteTable?: () => void;
}

export function TableCanvas(props: TableCanvasProps): JSX.Element {
  const zh = () => resolvedLocale() === "zh-CN";
  const state = createTableCanvasState();
  const {
    tables, activeTableId, records, recordsTotal, loading, loadingMore, viewMode,
    filterBarOpen, searchRaw, searchCommitted, filterFieldKey, filterValueRaw, filterValueCommitted,
    tableSort, tableSelection, columnWidths, kanbanGroupByField, calendarDateField, ganttEndDateField,
    hierarchyEnabled, viewLocked, viewOwnerUserId, activeFormConfig, activeDashboardConfig,
    savedViews, activeSavedViewId, saveViewDialogOpen, saveViewName, saveViewError,
    advancedFilterGroup, advancedSorts, groupByConfig,
    fieldMetaByKey, relatedRecordsByTable, spaceMembers,
    localIcon, localCoverUrl, localCoverPosition, localIsPinned,
    inlineBarOpen, selectedRowIndex, focusedCell, selectionRange, editingCell, editSeedText,
    gridImeComposing, inlineFieldKey, inlineEditValue, inlineBoolValue, inlineSaving,
    hiddenColumnKeys, frozenColumnKeys, inlineCreatingRow, deleteFieldTarget, deletingField,
    drawerRecord, drawerDraftCells, drawerSaving, drawerLiveSyncing, drawerComposing,
    rowPageMode, propertyOrder,
    createTableOpen, createTableName, createTablePreset, createTableError, creatingTable,
    renameTableOpen, renameTableName, renameTableError, renamingTable, deleteTableTarget, deletingTable,
    fieldDialogOpen, editingFieldId, newFieldName, newFieldType, newFieldOptionItems,
    newFieldRelationTarget, newFieldReminderEnabled, newFieldAllowMultipleMembers,
    newFieldRollupRelationKey, newFieldRollupTargetKey, newFieldRollupOp, newFieldFormulaExpr,
    feishuFieldDraft, insertFieldPosition, fieldError, savingField,
    createRecOpen, createRecTitle, createRecStatus, createRecError, creatingRec,
    importDialogOpen, importingRecords, rowEditorSession,
  } = state;

  cleanup(() => {
    rowEditorSession.dispose();
  });

  const derived = createTableDerivedState(state, {
    getNodeMeta: () => props.nodeMeta,
    getExternalBreadcrumbs: () => props.externalBreadcrumbs,
  });
  const {
    activeTable, siblingTables, effectiveIcon, effectiveCoverUrl, effectiveCoverPosition,
    effectiveIsPinned, tableBreadcrumbs, derivedBatch, effectiveSorts, visibleRecords,
    groupedGridSections, selectedGridRecord, visibleFields, dataTableColumns, dataTableRows,
    activeInlineField, hasMoreRecords,
  } = derived;

  /* ── Local Storage Preferences & Single-Shot Data Loader ───────────── */

  const storagePrefs = createTableStoragePrefs({
    activeTable,
    activeTableId,
    tables,
    savedViews,
    activeSavedViewId,
    fieldMetaByKey,
    frozenColumnKeys,
    hiddenColumnKeys,
    propertyOrder,
    rowPageMode,
    localIcon,
    localCoverUrl,
    localCoverPosition,
    localIsPinned,
    effectiveIcon,
    effectiveCoverUrl,
    effectiveCoverPosition,
    effectiveIsPinned,
    onFieldMetaCached: (spaceId, tableId, fieldMeta) =>
      writeTableSessionCache(spaceId, tableId, { fieldMeta }),
    ensureRelatedRecords: (targetTableId) => dataLoader.ensureRelatedRecords(targetTableId),
    getOnUpdateNodeMeta: () => props.onUpdateNodeMeta,
  });

  const dataLoader = createTableDataLoader({
    activeTable,
    activeTableId,
    tables,
    records,
    recordsTotal,
    loading,
    loadingMore,
    viewMode,
    savedViews,
    activeSavedViewId,
    fieldMetaByKey,
    relatedRecordsByTable,
    spaceMembers,
    tableSort,
    tableSelection,
    selectedRowIndex,
    inlineBarOpen,
    inlineFieldKey,
    focusedCell,
    selectionRange,
    editingCell,
    editSeedText,
    filterFieldKey,
    filterValueRaw,
    filterValueCommitted,
    searchRaw,
    searchCommitted,
    advancedFilterGroup,
    advancedSorts,
    groupByConfig,
    kanbanGroupByField,
    calendarDateField,
    getPropTableId: () => props.tableId ?? null,
    getOnSelectTableId: () => props.onSelectTableId,
    onTableLoadStartPrefs: (spaceId, tableId) => {
      ganttEndDateField.set(null);
      hierarchyEnabled.set(false);
      viewLocked.set(false);
      viewOwnerUserId.set(null);
      activeFormConfig.set(null);
      activeDashboardConfig.set(null);
      void storagePrefs.loadFrozenColumnsForTable(spaceId, tableId);
      void storagePrefs.loadPropertyOrderForTable(spaceId, tableId);
      void storagePrefs.loadLocalTableChrome(tableId);
    },
    onTableLoadedHydratePrefs: (spaceId, tableId, fields, views) => {
      void storagePrefs.loadSavedViewsForTable(spaceId, tableId, views);
      void storagePrefs.hydrateFieldMetaFromFields(spaceId, tableId, fields);
      void storagePrefs.loadHiddenColumnsForTable(spaceId, tableId, fields);
    },
  });

  const {
    updateTableChromeMeta,
    persistSavedViews,
    persistFieldMeta,
    persistFrozenColumns,
    persistPropertyOrder,
    persistHiddenColumns,
    loadRowPageMode,
    handleRowPageModeChange,
  } = storagePrefs;

  const {
    loadSpaceMembersForSpace,
    ensureRelatedRecords,
    loadRecordsForTable,
    handleLoadMoreRecords,
    loadTablesForSpace,
    selectTable,
  } = dataLoader;

  effect(() => {
    const spaceId = activeSpaceId();
    const _tick = dataRefreshTick();
    void _tick;
    void Promise.resolve().then(() => {
      void loadRowPageMode(spaceId);
      void loadSpaceMembersForSpace(spaceId);
      void loadTablesForSpace(spaceId);
    });
  });

  effect(() => {
    const targetId = props.tableId ?? null;
    if (!targetId) return;
    if (activeTableId() === targetId) return;
    const matched = tables().find((tb) => tb.id === targetId);
    if (matched) {
      void Promise.resolve().then(() => {
        if (activeTableId() === targetId) return;
        selectTable(matched, false);
      });
    }
  });

  let lastNewSeq = newItemRequest().seq;
  effect(() => {
    const req = newItemRequest();
    if (req.seq !== lastNewSeq) {
      lastNewSeq = req.seq;
      if (req.route === "tables" || (req.route === "workspace" && props.hideSidebar)) {
        void Promise.resolve().then(() => {
          if (activeTable()) {
            createRecTitle.set("");
            createRecStatus.set("");
            createRecError.set(null);
            createRecOpen.set(true);
          } else {
            createTableName.set("");
            createTableError.set(null);
            createTableOpen.set(true);
          }
        });
      }
    }
  });

  /* ── Record Patching with Sequence Tracking & Optimistic Locking ───── */

  const patchRecordSafely = createTableRecordPatcher({
    tables,
    activeTable,
    activeTableId,
    fieldMetaByKey,
    records,
    drawerRecord,
    drawerDraftCells,
    onRecordsCached: (spaceId, tableId, nextRecords) =>
      writeTableSessionCache(spaceId, tableId, { records: nextRecords }),
    reloadTable: (tableId) => loadRecordsForTable(tableId),
  });

  /* ── Field Management & Dynamic Option Creation ────────────────────── */

  const {
    handleEnsureFieldOption,
    resetFieldDialogDraft,
    handleOpenEditField,
    handleInsertColumnRelative,
    handleSaveField,
    handleDeleteField,
    handleConfirmDeleteField,
  } = createTableFieldActions({
    activeTable,
    tables,
    fieldMetaByKey,
    hiddenColumnKeys,
    frozenColumnKeys,
    fieldDialogOpen,
    editingFieldId,
    insertFieldPosition,
    newFieldName,
    newFieldType,
    newFieldOptionItems,
    newFieldRelationTarget,
    newFieldReminderEnabled,
    newFieldAllowMultipleMembers,
    newFieldRollupRelationKey,
    newFieldRollupTargetKey,
    newFieldRollupOp,
    newFieldFormulaExpr,
    feishuFieldDraft,
    fieldError,
    savingField,
    deleteFieldTarget,
    deletingField,
    persistFieldMeta,
    persistHiddenColumns,
    persistFrozenColumns,
    ensureRelatedRecords,
  });

  /* ── Row-as-Page Drawer Lifecycle (Zero Data Loss on Close/Escape) ─── */

  const rowDrawerActions = createTableRowDrawerActions({
    activeTable,
    activeTableId,
    fieldMetaByKey,
    records,
    recordsTotal,
    editingCell,
    editSeedText,
    tableSelection,
    selectedRowIndex,
    drawerRecord,
    drawerDraftCells,
    drawerSaving,
    drawerLiveSyncing,
    drawerComposing,
    rowEditorSession,
    patchRecordSafely,
  });
  cleanup(() => rowDrawerActions.dispose());
  const {
    openRowDrawer,
    closeRowDrawer,
    handleDrawerLiveCellChange,
    handleSaveRowDrawer,
    handleDeleteDrawerRecord,
  } = rowDrawerActions;

  /* ── Grid Cell Focus, Keyboard Traversal & TSV Copy/Paste ──────────── */

  const {
    syncInlineEditor,
    selectGridRowForEdit,
    focusGridCell,
    handleGridSaveCell,
    startInlineCellEdit,
    handleCommitInlineCell,
    handleCancelInlineCell,
    handleGridKeyDown,
  } = createTableGridInteraction({
    activeTable,
    visibleRecords,
    visibleFields,
    selectedGridRecord,
    activeInlineField,
    fieldMetaByKey,
    records,
    selectedRowIndex,
    inlineBarOpen,
    inlineFieldKey,
    inlineEditValue,
    inlineBoolValue,
    focusedCell,
    selectionRange,
    editingCell,
    editSeedText,
    tableSelection,
    gridImeComposing,
    getDataTableRef: () => state.dataTableRef.current,
    patchRecordSafely,
  });

  /* ── Column Resize, Record Mutations & Table CRUD ──────────────────── */

  const crudActions = createTableCrudActions({
    activeTable,
    activeTableId,
    tables,
    records,
    recordsTotal,
    columnWidths,
    selectedGridRecord,
    activeInlineField,
    inlineCreatingRow,
    inlineSaving,
    inlineEditValue,
    inlineBoolValue,
    createTableOpen,
    createTableName,
    createTablePreset,
    createTableError,
    creatingTable,
    createRecOpen,
    createRecTitle,
    createRecStatus,
    createRecError,
    creatingRec,
    renameTableOpen,
    renameTableName,
    renameTableError,
    renamingTable,
    deleteTableTarget,
    deletingTable,
    selectTable,
    patchRecordSafely,
    onRecordsCached: (spaceId, tableId, nextRecords, total) =>
      writeTableSessionCache(spaceId, tableId, { records: nextRecords, total }),
    onTableDeletedFromCache: (spaceId, tableId) => deleteTableSessionCache(spaceId, tableId),
  });
  cleanup(() => crudActions.dispose());
  const {
    handleColumnResize,
    handleCreateQuickRecordWithCells,
    handleCreateInlineRow,
    handleKanbanMoveCard,
    handleInlineSaveCellValue,
    handleInlineQuickSave,
    handleCreateTable,
    handleCreateRecord,
    handleRenameTable,
    handleDeleteTable,
  } = crudActions;

  /* ── Feishu Bitable Actions (Button, AI Fill, Hierarchy) ───────────── */

  const {
    handleTriggerTableButton,
    handleAiFillCell,
    handleBatchAiFill,
    handleAddChildRecord,
    handleClearParent,
  } = createTableFeishuActions({
    activeTable,
    visibleRecords,
    records,
    recordsTotal,
    drawerRecord,
    onRecordsCached: (spaceId, tableId, nextRecords, total) =>
      writeTableSessionCache(spaceId, tableId, { records: nextRecords, total }),
  });

  /* ── Saved Views (All 7 Views + Protection + Form/BI Config) ───────── */

  const {
    handleApplySavedView,
    handleResetToDefaultView,
    handlePersistCurrentAdvancedView,
    handleConfirmSaveView,
    handleDeleteSavedView,
    handleToggleViewLock,
    handleTogglePersonalView,
    handleToggleHierarchy,
    handleSaveFormConfig,
    handleSaveDashboardConfig,
  } = createTableSavedViewActions({
    activeTable,
    effectiveSorts,
    savedViews,
    activeSavedViewId,
    viewMode,
    filterBarOpen,
    filterFieldKey,
    filterValueRaw,
    filterValueCommitted,
    searchRaw,
    searchCommitted,
    advancedFilterGroup,
    advancedSorts,
    groupByConfig,
    kanbanGroupByField,
    calendarDateField,
    ganttEndDateField,
    hierarchyEnabled,
    viewLocked,
    viewOwnerUserId,
    activeFormConfig,
    activeDashboardConfig,
    frozenColumnKeys,
    hiddenColumnKeys,
    tableSort,
    saveViewDialogOpen,
    saveViewName,
    saveViewError,
    persistSavedViews,
  });

  /* ── Bulk CSV Import & CSV / Obsidian Export ───────────────────────── */

  const {
    handleBulkImportRecords,
    handleExportTableCsv,
    handleCopyObsidianProjection,
    handleExportTableObsidian,
  } = createTableExportActions({
    activeTable,
    fieldMetaByKey,
    enrichedRecords: () => derivedBatch().enrichedRecords,
    drawerRecord,
    drawerDraftCells,
    getRowMarkdown: () => rowEditorSession.getMarkdown(),
    setImporting: (importing) => importingRecords.set(importing),
    reloadRecords: loadRecordsForTable,
  });

  const openRelationLink = createRelationLinkOpener({ tables, selectTable });

  const openFieldManager = () => {
    resetFieldDialogDraft();
    fieldDialogOpen.set(true);
  };
  const openRenameTable = () => {
    const tbl = activeTable();
    if (!tbl) return;
    renameTableName.set(tbl.name);
    renameTableError.set(null);
    renameTableOpen.set(true);
  };

  return (
    <View class="flex-1 flex-row bg-background overflow-hidden" testID="tables-view">
      <TablesSidebar
        hideSidebar={props.hideSidebar}
        tables={tables}
        activeTableId={activeTableId}
        onSelectTable={selectTable}
        onCreateTable={() => {
          createTableName.set("");
          createTableError.set(null);
          createTableOpen.set(true);
        }}
      />

      {/* Main Table Workspace */}
      <View class="relative flex-1 flex-col overflow-hidden bg-background">
        <If
          when={Boolean(activeTable())}
          else={
            <View class="flex-1 items-center justify-center p-8">
              <ToneEmpty
                title={t("tables.emptyCanvas")}
                actionLabel={t("tables.newTable")}
                onAction={() => {
                  createTableName.set("");
                  createTableError.set(null);
                  createTableOpen.set(true);
                }}
              />
            </View>
          }
        >
          <WorkspacePageChrome
            breadcrumbs={tableBreadcrumbs()} breadcrumbsTestID="tables-breadcrumbs"
            canNavigateBack={props.canNavigateBack} canNavigateForward={props.canNavigateForward}
            onNavigateBack={props.onNavigateBack} onNavigateForward={props.onNavigateForward}
            contentMaxWidthClass="w-full" headerPaddingClass="px-6" headerInsetClass="pl-0"
            icon={effectiveIcon()} coverUrl={effectiveCoverUrl()} coverPosition={effectiveCoverPosition()}
            isPinned={effectiveIsPinned()}
            updatedAt={props.nodeMeta?.updatedAt ?? activeTable()?.updated_at ?? null}
            shareUri={
              props.nodeMeta?.shareUri ??
              (activeTable() ? `fdb://${activeSpaceId()}/table/${activeTable()!.id}` : null)
            }
            onBreadcrumbPress={(id) => {
              props.onExternalBreadcrumbPress?.(id);
            }}
            onChangeIcon={(icon) => updateTableChromeMeta({ icon })}
            onChangeCover={(coverUrl, coverPosition) =>
              updateTableChromeMeta({
                cover_url: coverUrl,
                ...(coverPosition !== undefined ? { cover_position: coverPosition } : {}),
              })
            }
            onTogglePin={() => updateTableChromeMeta({ is_pinned: !effectiveIsPinned() })}
            onDuplicate={props.onDuplicateTable}
            onDelete={() => {
              if (props.onDeleteTable) {
                props.onDeleteTable();
                return;
              }
              const tbl = activeTable();
              if (tbl) deleteTableTarget.set(tbl);
            }}
            extraMoreActions={[
              { id: "fields", label: t("tables.fields"), onPress: openFieldManager },
              { id: "import-csv", label: zh() ? "导入 CSV / JSON" : "Import CSV / JSON", onPress: () => importDialogOpen.set(true) },
              { id: "export-csv", label: zh() ? "导出 CSV" : "Export CSV", onPress: () => void handleExportTableCsv() },
              { id: "rename", label: t("common.rename"), onPress: openRenameTable },
              { id: "export", label: t("tables.exportObsidian"), onPress: () => void handleExportTableObsidian() },
            ]}
            headerSlot={
              <TableHeaderBar
                activeTable={activeTable}
                viewMode={viewMode}
                savedViews={savedViews}
                activeSavedViewId={activeSavedViewId}
                filterBarOpen={filterBarOpen}
                fieldMetaByKey={fieldMetaByKey}
                hiddenColumnKeys={hiddenColumnKeys}
                hierarchyEnabled={hierarchyEnabled}
                viewLocked={viewLocked}
                personalView={() => Boolean(viewOwnerUserId())}
                onToggleHierarchy={handleToggleHierarchy}
                onToggleViewLock={handleToggleViewLock}
                onTogglePersonalView={handleTogglePersonalView}
                onViewModeChange={(mode) => viewMode.set(mode)}
                onResetToDefaultView={handleResetToDefaultView}
                onApplySavedView={handleApplySavedView}
                onDeleteSavedView={handleDeleteSavedView}
                onOpenSaveView={() => {
                  saveViewName.set("");
                  saveViewError.set(null);
                  saveViewDialogOpen.set(true);
                }}
                onToggleFilterBar={() => filterBarOpen.update((v) => !v)}
                onToggleColumn={(key) => {
                  const tbl = activeTable();
                  if (!tbl) return;
                  persistHiddenColumns(toggleColumnVisibility(tbl.fields, hiddenColumnKeys(), key));
                }}
                onRestoreAllColumns={() => persistHiddenColumns(restoreAllHiddenColumns())}
                onOpenFieldManager={openFieldManager}
                onOpenImport={() => importDialogOpen.set(true)}
                onExportCsv={handleExportTableCsv}
                onExportObsidian={handleExportTableObsidian}
                onRequestRename={openRenameTable}
                onRequestDelete={() => {
                  const tbl = activeTable();
                  if (tbl) deleteTableTarget.set(tbl);
                }}
                onRequestCreateRecord={() => {
                  createRecTitle.set("");
                  createRecStatus.set("");
                  createRecError.set(null);
                  createRecOpen.set(true);
                }}
              />
            }
          >
            {/* W21: On-demand Advanced AND/OR Filter Groups, Multi-Level Sort & Group-By Bar */}
            <If when={filterBarOpen()}>
              <TableFilterSortBar
                fields={activeTable()?.fields ?? []}
                searchRaw={searchRaw()}
                filterFieldKey={filterFieldKey()}
                filterValueRaw={filterValueRaw()}
                filterGroup={advancedFilterGroup()}
                sorts={advancedSorts()}
                groupBy={groupByConfig()}
                hasActiveSavedView={Boolean(activeSavedViewId())}
                onSearchChange={(v) => searchRaw.set(v)}
                onSearchCommit={(v) => searchCommitted.set(v)}
                onFilterFieldChange={(key) => filterFieldKey.set(key)}
                onFilterValueChange={(v) => filterValueRaw.set(v)}
                onFilterValueCommit={(v) => filterValueCommitted.set(v)}
                onFilterGroupChange={(next) => advancedFilterGroup.set(next)}
                onSortsChange={(next) => {
                  advancedSorts.set(next);
                  const first = next[0];
                  tableSort.set(
                    first
                      ? {
                          key: first.field,
                          direction: first.dir === "desc" ? "descending" : "ascending",
                        }
                      : null,
                  );
                }}
                onGroupByChange={(next) => groupByConfig.set(next)}
                onPersistToView={handlePersistCurrentAdvancedView}
                onResetAll={() => {
                  searchRaw.set("");
                  searchCommitted.set("");
                  filterFieldKey.set("__all__");
                  filterValueRaw.set("");
                  filterValueCommitted.set("");
                  advancedFilterGroup.set(null);
                  advancedSorts.set([]);
                  groupByConfig.set(null);
                  tableSort.set(null);
                }}
              />
            </If>

            {/* View 1: Modular Grid View */}
            <If when={viewMode() === "grid" && Boolean(activeTable())}>
              <TableGridView
                spaceId={activeSpaceId()}
                table={activeTable()!}
                siblingTables={siblingTables()}
                visibleFields={visibleFields()}
                visibleRecords={visibleRecords()}
                enrichedVisibleRecords={visibleRecords()}
                totalRecords={recordsTotal()}
                loadedRecordCount={records().length}
                hasMoreRecords={hasMoreRecords()}
                loadingMore={loadingMore()}
                loading={loading()}
                dataTableColumns={dataTableColumns()}
                dataTableRows={dataTableRows()}
                tableSort={tableSort()}
                tableSelection={tableSelection()}
                groupByConfig={groupByConfig()}
                groupedGridSections={groupedGridSections()}
                fieldMetaByKey={fieldMetaByKey()}
                relatedRecordsByTable={relatedRecordsByTable()}
                spaceMembers={spaceMembers()}
                computedCellMap={derivedBatch().computedCellMap}
                hiddenColumnKeys={hiddenColumnKeys()}
                frozenColumnKeys={frozenColumnKeys()}
                focusedCell={focusedCell}
                selectionRange={selectionRange}
                editingCell={editingCell}
                editSeedText={editSeedText}
                inlineBarOpen={inlineBarOpen()}
                selectedGridRecord={selectedGridRecord()}
                activeInlineField={activeInlineField()}
                inlineEditValue={inlineEditValue()}
                inlineBoolValue={inlineBoolValue()}
                inlineSaving={inlineSaving()}
                inlineCreatingRow={inlineCreatingRow()}
                hierarchyEnabled={hierarchyEnabled()}
                onBindDataTableRef={(node) => {
                  state.dataTableRef.current = node;
                }}
                onGridKeyDown={handleGridKeyDown}
                onGroupByChange={(next) => groupByConfig.set(next)}
                onColumnSort={(key, dir) => {
                  tableSort.set(dir ? { key, direction: dir } : null);
                  if (dir) {
                    advancedSorts.set([{ field: key, dir: dir === "descending" ? "desc" : "asc" }]);
                  } else {
                    advancedSorts.update((list) => list.filter((s) => s.field !== key));
                  }
                }}
                onInsertColumn={handleInsertColumnRelative}
                onToggleFreeze={(key) =>
                  persistFrozenColumns(toggleFrozenColumn(frozenColumnKeys(), key))
                }
                onHideColumn={(key) => {
                  const tbl = activeTable();
                  if (!tbl) return;
                  persistHiddenColumns(
                    toggleColumnVisibility(tbl.fields, hiddenColumnKeys(), key, false),
                  );
                }}
                onEditField={handleOpenEditField}
                onBatchAiFill={(f) => void handleBatchAiFill(f)}
                onRequestDeleteField={(f) => deleteFieldTarget.set(f)}
                onConfirmedDeleteField={(f) => void handleDeleteField(f)}
                onFocusCell={(r, c) => focusGridCell(r, c, false)}
                onStartEdit={startInlineCellEdit}
                onCommitEdit={handleCommitInlineCell}
                onCancelEdit={handleCancelInlineCell}
                onToggleBoolean={(r, f, next) => void handleGridSaveCell(r, f, next)}
                onTriggerButton={handleTriggerTableButton}
                onAiFillCell={handleAiFillCell}
                onAddChildRecord={handleAddChildRecord}
                onClearParent={handleClearParent}
                onEnsureRelatedRecords={ensureRelatedRecords}
                onEnsureFieldOption={handleEnsureFieldOption}
                onOpenRowPage={openRowDrawer}
                onOpenRelation={openRelationLink}
                onImeChange={(comp) => gridImeComposing.set(comp)}
                onSelectionChange={(selection) => {
                  tableSelection.set(selection);
                  const selObj = selection as unknown as {
                    row?: number;
                    column?: number;
                    key?: string;
                    focus?: { row?: number; column?: number };
                    active?: { row?: number; column?: number };
                  } | null;
                  const rowIdx = selObj?.focus?.row ?? selObj?.active?.row ?? selObj?.row;
                  const colIdx = selObj?.focus?.column ?? selObj?.active?.column ?? selObj?.column;
                  if (typeof rowIdx === "number" && rowIdx >= 0) {
                    const resolvedCol = typeof colIdx === "number" && colIdx >= 0 ? colIdx : 0;
                    focusedCell.set({ row: rowIdx, col: resolvedCol });
                    const colKey = selObj?.key ?? visibleFields()[resolvedCol]?.key;
                    selectGridRowForEdit(rowIdx, colKey, false);
                  }
                }}
                onSortChange={(sort) => tableSort.set(sort)}
                onColumnResize={handleColumnResize}
                onRowActivate={(row) => {
                  if (editingCell()) return;
                  startInlineCellEdit(row, focusedCell()?.col ?? 0, null);
                }}
                onDoublePress={(row, col) => {
                  if (typeof row === "number" && typeof col === "number") {
                    startInlineCellEdit(row, col, null);
                  }
                }}
                onRowPress={(row, col, clicks) => {
                  if (!visibleRecords()[row]) return;
                  focusGridCell(row, col);
                  if (clicks >= 2) startInlineCellEdit(row, col, null);
                }}
                onCreateInlineRow={handleCreateInlineRow}
                onLoadMoreRecords={() => void handleLoadMoreRecords()}
                onOpenInlineBar={() => selectGridRowForEdit(selectedRowIndex() ?? 0, undefined, true)}
                onCloseInlineBar={() => inlineBarOpen.set(false)}
                onSelectInlineField={syncInlineEditor}
                onInlineEditValueChange={(v) => inlineEditValue.set(v)}
                onInlineQuickSave={() => void handleInlineQuickSave()}
                onInlineSaveCellValue={(field, nextVal) => {
                  if (field.type === "boolean") inlineBoolValue.set(Boolean(nextVal));
                  void handleInlineSaveCellValue(field, nextVal);
                }}
              />
            </If>

            {/* Views 2–7: Kanban, Gallery, Calendar, Gantt, Form, BI Dashboard */}
            <TableSecondaryViews
              spaceId={activeSpaceId()}
              viewMode={viewMode}
              activeTable={activeTable}
              tables={tables}
              siblingTables={siblingTables}
              visibleRecords={visibleRecords}
              enrichedRecords={() => derivedBatch().enrichedRecords}
              fieldMetaByKey={fieldMetaByKey}
              relatedRecordsByTable={relatedRecordsByTable}
              spaceMembers={spaceMembers}
              computedCellMap={() => derivedBatch().computedCellMap}
              savedViews={savedViews}
              kanbanGroupByField={kanbanGroupByField}
              calendarDateField={calendarDateField}
              ganttEndDateField={ganttEndDateField}
              formConfig={activeFormConfig}
              dashboardConfig={activeDashboardConfig}
              viewLocked={viewLocked}
              hasMoreRecords={hasMoreRecords}
              totalRecords={recordsTotal}
              loadedRecordCount={() => records().length}
              loadingMore={loadingMore}
              onKanbanGroupByChange={(k) => kanbanGroupByField.set(k)}
              onCalendarDateFieldChange={(k) => calendarDateField.set(k)}
              onGanttEndDateFieldChange={(k) => ganttEndDateField.set(k)}
              onOpenRow={openRowDrawer}
              onMoveKanbanCard={(rec, fieldKey, val) => void handleKanbanMoveCard(rec, fieldKey, val)}
              onQuickCreateRecord={handleCreateQuickRecordWithCells}
              onPatchRecordCells={async (rec, cells) => {
                const tbl = activeTable();
                if (!tbl) return;
                await patchRecordSafely(
                  tbl.id,
                  rec.id,
                  {
                    cells: cells as TableRecord["cells"],
                    ...(typeof rec.version === "number" ? { expected_version: rec.version } : {}),
                  },
                  rec,
                );
              }}
              onSaveFormConfig={handleSaveFormConfig}
              onSaveDashboardConfig={handleSaveDashboardConfig}
              onJumpToView={(targetViewId, targetMode) => {
                if (targetViewId) {
                  const hit = savedViews().find((v) => v.id === targetViewId);
                  if (hit) {
                    handleApplySavedView(hit);
                    return;
                  }
                }
                viewMode.set(targetMode ?? "grid");
              }}
              onEnsureRelatedRecords={ensureRelatedRecords}
              onEnsureFieldOption={handleEnsureFieldOption}
              onLoadMoreRecords={() => void handleLoadMoreRecords()}
            />
          </WorkspacePageChrome>
        </If>

        {/* W23: Row-as-Page 3-Mode Open Modal */}
        <TableRowPageOverlay
          state={state}
          derived={derived}
          actions={{
            onModeChange: handleRowPageModeChange,
            onPropertyOrderChange: persistPropertyOrder,
            onEnsureRelatedRecords: ensureRelatedRecords,
            onEnsureFieldOption: handleEnsureFieldOption,
            onClose: closeRowDrawer,
            onCellChange: handleDrawerLiveCellChange,
            onSave: handleSaveRowDrawer,
            onDelete: handleDeleteDrawerRecord,
            onCopyMarkdown: handleCopyObsidianProjection,
            onOpenRelation: openRelationLink,
            onTriggerButton: handleTriggerTableButton,
            onAiFillCell: handleAiFillCell,
          }}
        />
      </View>

      {/* Modular Table Dialogs (Create/Rename/Delete, Field Manager + Palette, Import CSV/JSON) */}
      <TableDialogsOverlay
        state={state}
        derived={derived}
        actions={{
          onConfirmDeleteField: handleConfirmDeleteField,
          onConfirmCreateTable: handleCreateTable,
          onEditExistingField: handleOpenEditField,
          onDeleteExistingField: handleDeleteField,
          onConfirmSaveField: handleSaveField,
          onConfirmCreateRec: handleCreateRecord,
          onConfirmRenameTable: handleRenameTable,
          onConfirmSaveView: handleConfirmSaveView,
          onConfirmDeleteTable: handleDeleteTable,
          onConfirmImportRecords: handleBulkImportRecords,
        }}
      />
    </View>
  );
}

export function TablesView(): JSX.Element {
  return <TableCanvas />;
}

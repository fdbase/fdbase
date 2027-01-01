import { ChevronLeft, ChevronRight, Plus, Table2, X } from 'lucide-react';
import type { RecordId, TableId } from '../api/types';
import { RowPageDrawer } from '../components/tables/RowPageDrawer';
import { TableDashboardView } from '../components/tables/TableDashboardView';
import { TableDialogs } from '../components/tables/TableDialogs';
import { TableFilterBar } from '../components/tables/TableFilterBar';
import { TableGrid } from '../components/tables/TableGrid';
import { TableMultiViews } from '../components/tables/TableMultiViews';
import { TablesRoster } from '../components/tables/TablesRoster';
import { TablesToolbar } from '../components/tables/TablesToolbar';
import { PAGE_SIZE, useTables } from '../hooks/useTables';
import { useAppWorkspace } from '../state/app-store';
import './tables-view.css';
import '../components/tables/table-feishu.css';
import '../components/tables/table-feishu-dashboard.css';

export interface TablesViewProps {
  selectedTableId: TableId | null;
  onSelectTable: (id: TableId | null) => void;
  initialRecordId?: RecordId | null;
  onConsumeInitialRecordId?: () => void;
  rosterCollapsed?: boolean;
}

export function TablesView({
  selectedTableId,
  onSelectTable,
  initialRecordId = null,
  onConsumeInitialRecordId,
  rosterCollapsed = false,
}: TablesViewProps) {
  const { spaces } = useAppWorkspace();
  const state = useTables({
    spaces,
    selectedTableId,
    onSelectTable,
    initialRecordId,
    onConsumeInitialRecordId,
  });

  const { modal, popover } = state;

  return (
    <div className="tables-shell">
      {!rosterCollapsed ? (
        <TablesRoster
          spaces={spaces}
          effectiveSpaceId={state.effectiveSpaceId}
          onSpaceChange={state.handleSpaceChange}
          tables={state.tables}
          filteredTables={state.filteredRosterTables}
          selectedTableId={selectedTableId}
          onSelectTable={onSelectTable}
          loading={state.loadingTables}
          error={state.rosterError}
          searchOpen={state.rosterSearchOpen}
          searchInput={state.rosterSearchInput}
          searchInputRef={state.rosterSearchInputRef}
          onToggleSearch={state.toggleRosterSearch}
          onSearchChange={state.handleRosterSearchChange}
          onSearchCompositionStart={state.handleRosterSearchCompositionStart}
          onSearchCompositionEnd={state.handleRosterSearchCompositionEnd}
          onClearSearch={state.clearRosterSearch}
          popover={popover}
          onSetRosterMenuOpen={state.setRosterMenuOpen}
          onOpenCreateTable={state.openCreateTableDialog}
          onOpenRenameTable={state.openRenameTableDialog}
          onOpenDeleteTable={state.openDeleteTableDialog}
        />
      ) : null}

      {!selectedTableId ? (
        <div className="tables-canvas tables-canvas-empty">
          <div className="tables-empty-state">
            <div className="tables-empty-icon" aria-hidden="true">
              <Table2 size={22} strokeWidth={1.6} />
            </div>
            <h2 className="tables-empty-title">多维数据表</h2>
            <button
              type="button"
              className="tables-btn-primary"
              disabled={!state.effectiveSpaceId}
              onClick={state.openCreateTableDialog}
            >
              <Plus size={15} strokeWidth={1.9} />
              <span>新建数据表</span>
            </button>
          </div>
        </div>
      ) : state.loadingDetail && !state.tableDetail ? (
        <div className="tables-canvas">
          <div className="tables-status-hint" role="status">
            正在加载数据表结构…
          </div>
        </div>
      ) : state.tableDetail ? (
        <div className="tables-canvas">
          <TablesToolbar
            table={state.tableDetail.table}
            fields={state.orderedFields}
            savedViews={state.savedViews}
            activeViewId={state.activeViewId}
            activeViewKind={state.activeViewKind}
            hierarchyEnabled={state.hierarchyEnabled}
            viewLocked={state.viewLocked}
            viewOwnerUserId={state.viewOwnerUserId}
            currentUserId={state.currentUserId}
            hiddenFields={state.hiddenFields}
            savingViews={state.savingViews}
            onSelectSavedView={state.selectSavedView}
            onSelectViewKind={state.selectViewKind}
            onSaveCurrentView={state.saveCurrentView}
            onDeleteSavedView={state.deleteSavedView}
            onToggleHierarchy={state.toggleHierarchy}
            onToggleViewLock={state.toggleViewLock}
            onTogglePersonalView={state.togglePersonalView}
            onToggleFieldVisibility={state.toggleFieldVisibility}
            onResetVisibleFields={state.resetVisibleFields}
            queryInput={state.queryInput}
            onQueryInputChange={state.handleQueryInputChange}
            onQueryCompositionStart={state.handleQueryCompositionStart}
            onQueryCompositionEnd={state.handleQueryCompositionEnd}
            onClearQuerySearch={state.clearQuerySearch}
            sortField={state.sortField}
            sortDir={state.sortDir}
            onSortFieldChange={state.handleSortFieldChange}
            onToggleSortDir={state.toggleSortDir}
            filterBarOpen={state.filterBarOpen}
            activeFilterCount={state.activeFilterCount}
            onToggleFilterBar={state.toggleFilterBar}
            rowViewMode={state.rowViewMode}
            onChangeRowViewMode={state.setRowViewMode}
            popover={popover}
            onSetMoreActionsOpen={state.setMoreActionsOpen}
            onSetViewsMenuOpen={state.setViewsMenuOpen}
            onSetColumnsVisibilityOpen={state.setColumnsVisibilityOpen}
            exportingCsv={state.exportingCsv}
            exportingObsidian={state.exportingObsidian}
            onOpenCreateField={state.openCreateFieldDialog}
            onOpenImport={state.openImportDialog}
            onExportCsv={() => void state.handleExportCsv()}
            onExportObsidian={() => void state.exportObsidianMarkdown()}
            onOpenCreateRecord={() => state.openCreateRecordDialog()}
          />

          {state.filterBarOpen ? (
            <TableFilterBar
              fields={state.orderedFields}
              group={state.filterGroup}
              onChange={state.handleFilterGroupChange}
              onReset={state.resetFilters}
              onClose={state.closeFilterBar}
            />
          ) : null}

          {state.canvasNotice ? (
            <div
              className={
                state.canvasNotice.kind === 'error'
                  ? 'tables-banner-error'
                  : 'tables-banner-info'
              }
              role={state.canvasNotice.kind === 'error' ? 'alert' : 'status'}
            >
              <span>{state.canvasNotice.message}</span>
              <button
                type="button"
                aria-label="关闭提示"
                onClick={state.dismissCanvasNotice}
              >
                <X size={13} strokeWidth={1.75} />
              </button>
            </div>
          ) : null}

          {state.activeViewKind === 'grid' ? (
            <TableGrid
              fields={state.visibleFields}
              records={state.records}
              loading={state.loadingRecords}
              hasActiveSearchOrFilter={Boolean(
                state.effectiveQuery || state.activeFilterCount > 0,
              )}
              hierarchyEnabled={state.hierarchyEnabled}
              pageOffset={state.pageOffset}
              sortField={state.sortField}
              sortDir={state.sortDir}
              columnWidths={state.columnWidths}
              resizingFieldId={state.resizingFieldId}
              editingCell={state.editingCell}
              cellComposingRef={state.cellComposingRef}
              popover={popover}
              memberNameMap={state.memberNameMap}
              onHeaderSortClick={state.handleHeaderSortClick}
              onSetHeaderMenuOpen={state.setHeaderMenuOpen}
              onOpenCreateField={state.openCreateFieldDialog}
              onOpenEditField={state.openEditFieldDialog}
              onOpenDeleteField={state.openDeleteFieldDialog}
              onStartResize={state.handleStartResize}
              onPatchCell={state.patchCellValue}
              onStartEdit={state.startInlineEdit}
              onUpdateEdit={state.updateEditingValue}
              onCancelEdit={state.cancelInlineEdit}
              onCommitEdit={state.commitInlineEdit}
              onSetMultiSelectOpen={state.setMultiSelectPopoverOpen}
              onOpenRecord={state.openRecordDetailSheet}
              onQuickAddRow={() => state.handleQuickAddRecord()}
              onAddChildRecord={(parentId) =>
                state.openCreateRecordDialog(undefined, parentId)
              }
              onClearParentRecord={state.handleClearParentRecord}
              onTriggerButton={state.handleTriggerButton}
              onAiFillCell={state.handleAiFillCell}
              onBatchAiFill={state.handleBatchAiFill}
            />
          ) : state.activeViewKind === 'dashboard' ? (
            <TableDashboardView
              tableId={state.tableDetail.table.id}
              fields={state.orderedFields}
              records={state.records}
              totalRecords={state.totalRecords}
              savedViews={state.savedViews}
              dashboardConfig={state.dashboardConfig}
              savingViews={state.savingViews}
              onSaveDashboardConfig={state.saveDashboardConfig}
              onSelectSavedView={state.selectSavedView}
            />
          ) : (
            <TableMultiViews
              viewKind={state.activeViewKind}
              table={state.tableDetail.table}
              activeViewId={state.activeViewId}
              fields={state.orderedFields}
              records={state.records}
              loading={state.loadingRecords}
              spaceMembers={state.spaceMembers}
              memberNameMap={state.memberNameMap}
              groupByField={state.groupByField}
              onChangeGroupByField={state.setGroupByField}
              dateField={state.dateField}
              onChangeDateField={state.setDateField}
              endDateField={state.endDateField}
              onChangeEndDateField={state.setEndDateField}
              coverField={state.coverField}
              onChangeCoverField={state.setCoverField}
              formConfig={state.formConfig}
              savingViews={state.savingViews}
              onSaveFormConfig={state.saveFormConfig}
              onRecordCreated={state.refreshTableAndRoster}
              onNotify={state.showCanvasInfo}
              onError={(msg) => state.setCanvasError(msg)}
              onOpenRecord={state.openRecordDetailSheet}
              onMoveKanbanCard={state.patchCellValue}
              onQuickAddInColumn={(groupField, colValue) => {
                if (groupField && colValue) {
                  state.openCreateRecordDialog({ [groupField.key]: colValue });
                } else {
                  state.openCreateRecordDialog();
                }
              }}
            />
          )}

          <footer className="tables-footer">
            <span className="tabular-nums">共 {state.totalRecords} 条记录</span>
            {state.totalPages > 1 ? (
              <div className="tables-footer-pages">
                <button
                  type="button"
                  className="tables-btn-secondary"
                  disabled={state.pageOffset === 0}
                  onClick={state.goPrevPage}
                >
                  <ChevronLeft size={13} strokeWidth={1.8} />
                  <span>上一页</span>
                </button>
                <span className="tabular-nums">
                  {state.currentPage} / {state.totalPages}
                </span>
                <button
                  type="button"
                  className="tables-btn-secondary"
                  disabled={state.pageOffset + PAGE_SIZE >= state.totalRecords}
                  onClick={state.goNextPage}
                >
                  <span>下一页</span>
                  <ChevronRight size={13} strokeWidth={1.8} />
                </button>
              </div>
            ) : null}
          </footer>
        </div>
      ) : null}

      <TableDialogs
        modal={modal}
        spaces={spaces}
        effectiveSpaceId={state.effectiveSpaceId}
        tables={state.tables}
        orderedFields={state.orderedFields}
        spaceMembers={state.spaceMembers}
        memberNameMap={state.memberNameMap}
        onCloseModal={state.closeModal}
        onSelectPreset={state.handleSelectPreset}
        onUpdateCreateTableField={state.updateCreateTableField}
        onCreateTableSubmit={(e) => void state.handleCreateTableSubmit(e)}
        createTableComposingRef={state.createTableComposingRef}
        onUpdateRenameTableField={state.updateRenameTableField}
        onRenameTableSubmit={(e) => void state.handleRenameTableSubmit(e)}
        renameTableComposingRef={state.renameTableComposingRef}
        onDeleteTableConfirm={() => void state.handleDeleteTableConfirm()}
        onUpdateFieldDialog={state.updateFieldDialog}
        onSaveFieldSubmit={(e) => void state.handleSaveFieldSubmit(e)}
        fieldComposingRef={state.fieldComposingRef}
        onDeleteFieldConfirm={() => void state.handleDeleteFieldConfirm()}
        onUpdateCreateRecordDraft={state.updateCreateRecordDraft}
        onCreateRecordSubmit={(e) => void state.handleCreateRecordSubmit(e)}
        createRecordComposingRef={state.createRecordComposingRef}
        onUpdateImportText={state.updateImportText}
        onImportSubmit={(e) => void state.handleImportSubmit(e)}
        importComposingRef={state.importComposingRef}
      />

      {state.tableDetail ? (
        <RowPageDrawer
          open={modal.kind === 'detail_sheet'}
          mode={state.rowViewMode}
          onChangeMode={state.setRowViewMode}
          onOpenChange={(open) => {
            if (!open) state.closeModal();
          }}
          table={state.tableDetail.table}
          fields={state.orderedFields}
          record={modal.kind === 'detail_sheet' ? modal.record : null}
          draft={modal.kind === 'detail_sheet' ? modal.draft : {}}
          bodyMarkdown={modal.kind === 'detail_sheet' ? modal.bodyMarkdown : ''}
          phase={modal.kind === 'detail_sheet' ? modal.phase : 'idle'}
          error={modal.kind === 'detail_sheet' ? modal.error : null}
          spaceMembers={state.spaceMembers}
          memberNameMap={state.memberNameMap}
          onChangeField={state.updateDetailDraft}
          onChangeBodyMarkdown={state.updateDetailBodyMarkdown}
          onTriggerButton={state.handleTriggerButton}
          onAiFillCell={state.handleAiFillCell}
          onSave={(e) => void state.handleSaveDetailSheet(e)}
          onDelete={() => void state.handleDeleteDetailRecord()}
        />
      ) : null}
    </div>
  );
}

/**
 * TableWorkspaceBody — Main view body rendered inside `WorkspacePageChrome`:
 * - W21 on-demand advanced filter / sort / group-by bar (`TableFilterSortBar`)
 * - View 1: Modular Grid View (`TableGridView`) with CJK IME & Excel keyboard traversal
 * - Views 2–7: Kanban, Gallery, Calendar, Gantt, Form, BI Dashboard (`TableSecondaryViews`)
 */
import type { JSX } from "nsh";
import { activeSpaceId } from "../../lib/store";
import type { TableRecord } from "../../lib/types";
import type { TableCanvasController } from "./tableCanvasController";
import type { TableCanvasState } from "./tableCanvasState";
import type { TableDerivedState } from "./tableDerivedState";
import { TableFilterSortBar } from "./TableFilterSortBar";
import { toggleColumnVisibility, toggleFrozenColumn } from "./tableGridHelpers";
import { TableGridView } from "./TableGridView";
import { TableSecondaryViews } from "./TableSecondaryViews";

export interface TableWorkspaceBodyProps {
  state: TableCanvasState;
  derived: TableDerivedState;
  ctrl: TableCanvasController;
}

export function TableWorkspaceBody(props: TableWorkspaceBodyProps): JSX.Element {
  return (
    <>
      {/* W21: On-demand Advanced AND/OR Filter Groups, Multi-Level Sort & Group-By Bar */}
      <If when={props.state.filterBarOpen()}>
        <TableFilterSortBar
          fields={props.derived.activeTable()?.fields ?? []}
          searchRaw={props.state.searchRaw()}
          filterFieldKey={props.state.filterFieldKey()}
          filterValueRaw={props.state.filterValueRaw()}
          filterGroup={props.state.advancedFilterGroup()}
          sorts={props.state.advancedSorts()}
          groupBy={props.state.groupByConfig()}
          hasActiveSavedView={Boolean(props.state.activeSavedViewId())}
          onSearchChange={(v) => props.state.searchRaw.set(v)}
          onSearchCommit={(v) => props.state.searchCommitted.set(v)}
          onFilterFieldChange={(key) => props.state.filterFieldKey.set(key)}
          onFilterValueChange={(v) => props.state.filterValueRaw.set(v)}
          onFilterValueCommit={(v) => props.state.filterValueCommitted.set(v)}
          onFilterGroupChange={(next) => props.state.advancedFilterGroup.set(next)}
          onSortsChange={(next) => {
            props.state.advancedSorts.set(next);
            const first = next[0];
            props.state.tableSort.set(
              first
                ? {
                    key: first.field,
                    direction: first.dir === "desc" ? "descending" : "ascending",
                  }
                : null,
            );
          }}
          onGroupByChange={(next) => props.state.groupByConfig.set(next)}
          onPersistToView={() => props.ctrl.handlePersistCurrentAdvancedView()}
          onResetAll={() => {
            props.state.searchRaw.set("");
            props.state.searchCommitted.set("");
            props.state.filterFieldKey.set("__all__");
            props.state.filterValueRaw.set("");
            props.state.filterValueCommitted.set("");
            props.state.advancedFilterGroup.set(null);
            props.state.advancedSorts.set([]);
            props.state.groupByConfig.set(null);
            props.state.tableSort.set(null);
          }}
        />
      </If>

      {/* View 1: Modular Grid View */}
      <If when={props.state.viewMode() === "grid" && Boolean(props.derived.activeTable())}>
        <TableGridView
          spaceId={activeSpaceId()}
          table={props.derived.activeTable()!}
          siblingTables={props.derived.siblingTables()}
          visibleFields={props.derived.visibleFields()}
          visibleRecords={props.derived.visibleRecords()}
          enrichedVisibleRecords={props.derived.visibleRecords()}
          totalRecords={props.state.recordsTotal()}
          loadedRecordCount={props.state.records().length}
          hasMoreRecords={props.derived.hasMoreRecords()}
          loadingMore={props.state.loadingMore()}
          loading={props.state.loading()}
          dataTableColumns={props.derived.dataTableColumns()}
          dataTableRows={props.derived.dataTableRows()}
          tableSort={props.state.tableSort()}
          tableSelection={props.state.tableSelection()}
          groupByConfig={props.state.groupByConfig()}
          groupedGridSections={props.derived.groupedGridSections()}
          fieldMetaByKey={props.state.fieldMetaByKey()}
          relatedRecordsByTable={props.state.relatedRecordsByTable()}
          spaceMembers={props.state.spaceMembers()}
          computedCellMap={props.derived.derivedBatch().computedCellMap}
          hiddenColumnKeys={props.state.hiddenColumnKeys()}
          frozenColumnKeys={props.state.frozenColumnKeys()}
          focusedCell={props.state.focusedCell}
          selectionRange={props.state.selectionRange}
          editingCell={props.state.editingCell}
          editSeedText={props.state.editSeedText}
          inlineBarOpen={props.state.inlineBarOpen()}
          selectedGridRecord={props.derived.selectedGridRecord()}
          activeInlineField={props.derived.activeInlineField()}
          inlineEditValue={props.state.inlineEditValue()}
          inlineBoolValue={props.state.inlineBoolValue()}
          inlineSaving={props.state.inlineSaving()}
          inlineCreatingRow={props.state.inlineCreatingRow()}
          hierarchyEnabled={props.state.hierarchyEnabled()}
          onBindDataTableRef={(node) => {
            props.state.dataTableRef.current = node;
          }}
          onGridKeyDown={(event) => props.ctrl.handleGridKeyDown(event)}
          onGroupByChange={(next) => props.state.groupByConfig.set(next)}
          onColumnSort={(key, dir) => {
            props.state.tableSort.set(dir ? { key, direction: dir } : null);
            if (dir) {
              props.state.advancedSorts.set([
                { field: key, dir: dir === "descending" ? "desc" : "asc" },
              ]);
            } else {
              props.state.advancedSorts.update((list) => list.filter((s) => s.field !== key));
            }
          }}
          onInsertColumn={(key, side) => props.ctrl.handleInsertColumnRelative(key, side)}
          onToggleFreeze={(key) =>
            props.ctrl.persistFrozenColumns(
              toggleFrozenColumn(props.state.frozenColumnKeys(), key),
            )
          }
          onHideColumn={(key) => {
            const tbl = props.derived.activeTable();
            if (!tbl) return;
            props.ctrl.persistHiddenColumns(
              toggleColumnVisibility(tbl.fields, props.state.hiddenColumnKeys(), key, false),
            );
          }}
          onEditField={(field) => props.ctrl.handleOpenEditField(field)}
          onBatchAiFill={(f) => void props.ctrl.handleBatchAiFill(f)}
          onRequestDeleteField={(f) => props.state.deleteFieldTarget.set(f)}
          onConfirmedDeleteField={(f) => void props.ctrl.handleDeleteField(f)}
          onFocusCell={(r, c) => props.ctrl.focusGridCell(r, c, false)}
          onStartEdit={(r, c, seed) => props.ctrl.startInlineCellEdit(r, c, seed)}
          onCommitEdit={(...args) => props.ctrl.handleCommitInlineCell(...args)}
          onCancelEdit={(...args) => props.ctrl.handleCancelInlineCell(...args)}
          onToggleBoolean={(r, f, next) => void props.ctrl.handleGridSaveCell(r, f, next)}
          onTriggerButton={(rec, field) => props.ctrl.handleTriggerTableButton(rec, field)}
          onAiFillCell={(rec, field) => props.ctrl.handleAiFillCell(rec, field)}
          onAddChildRecord={(rec) => props.ctrl.handleAddChildRecord(rec)}
          onClearParent={(rec) => props.ctrl.handleClearParent(rec)}
          onEnsureRelatedRecords={(tableId) => props.ctrl.ensureRelatedRecords(tableId)}
          onEnsureFieldOption={(field, label) =>
            props.ctrl.handleEnsureFieldOption(field, label)
          }
          onOpenRowPage={(rec) => props.ctrl.openRowDrawer(rec)}
          onOpenRelation={(link) => props.ctrl.openRelationLink(link)}
          onImeChange={(comp) => props.state.gridImeComposing.set(comp)}
          onSelectionChange={(selection) => {
            props.state.tableSelection.set(selection);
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
              props.state.focusedCell.set({ row: rowIdx, col: resolvedCol });
              const colKey = selObj?.key ?? props.derived.visibleFields()[resolvedCol]?.key;
              props.ctrl.selectGridRowForEdit(rowIdx, colKey, false);
            }
          }}
          onSortChange={(sort) => props.state.tableSort.set(sort)}
          onColumnResize={(key, width) => props.ctrl.handleColumnResize(key, width)}
          onRowActivate={(row) => {
            if (props.state.editingCell()) return;
            props.ctrl.startInlineCellEdit(row, props.state.focusedCell()?.col ?? 0, null);
          }}
          onDoublePress={(row, col) => {
            if (typeof row === "number" && typeof col === "number") {
              props.ctrl.startInlineCellEdit(row, col, null);
            }
          }}
          onRowPress={(row, col, clicks) => {
            if (!props.derived.visibleRecords()[row]) return;
            props.ctrl.focusGridCell(row, col);
            if (clicks >= 2) props.ctrl.startInlineCellEdit(row, col, null);
          }}
          onCreateInlineRow={(...args) => props.ctrl.handleCreateInlineRow(...args)}
          onLoadMoreRecords={() => void props.ctrl.handleLoadMoreRecords()}
          onOpenInlineBar={() =>
            props.ctrl.selectGridRowForEdit(props.state.selectedRowIndex() ?? 0, undefined, true)
          }
          onCloseInlineBar={() => props.state.inlineBarOpen.set(false)}
          onSelectInlineField={(...args) => props.ctrl.syncInlineEditor(...args)}
          onInlineEditValueChange={(v) => props.state.inlineEditValue.set(v)}
          onInlineQuickSave={() => void props.ctrl.handleInlineQuickSave()}
          onInlineSaveCellValue={(field, nextVal) => {
            if (field.type === "boolean") props.state.inlineBoolValue.set(Boolean(nextVal));
            void props.ctrl.handleInlineSaveCellValue(field, nextVal);
          }}
        />
      </If>

      {/* Views 2–7: Kanban, Gallery, Calendar, Gantt, Form, BI Dashboard */}
      <TableSecondaryViews
        spaceId={activeSpaceId()}
        viewMode={props.state.viewMode}
        activeTable={props.derived.activeTable}
        tables={props.state.tables}
        siblingTables={props.derived.siblingTables}
        visibleRecords={props.derived.visibleRecords}
        enrichedRecords={() => props.derived.derivedBatch().enrichedRecords}
        fieldMetaByKey={props.state.fieldMetaByKey}
        relatedRecordsByTable={props.state.relatedRecordsByTable}
        spaceMembers={props.state.spaceMembers}
        computedCellMap={() => props.derived.derivedBatch().computedCellMap}
        savedViews={props.state.savedViews}
        kanbanGroupByField={props.state.kanbanGroupByField}
        calendarDateField={props.state.calendarDateField}
        ganttEndDateField={props.state.ganttEndDateField}
        formConfig={props.state.activeFormConfig}
        dashboardConfig={props.state.activeDashboardConfig}
        viewLocked={props.state.viewLocked}
        hasMoreRecords={props.derived.hasMoreRecords}
        totalRecords={props.state.recordsTotal}
        loadedRecordCount={() => props.state.records().length}
        loadingMore={props.state.loadingMore}
        onKanbanGroupByChange={(k) => props.state.kanbanGroupByField.set(k)}
        onCalendarDateFieldChange={(k) => props.state.calendarDateField.set(k)}
        onGanttEndDateFieldChange={(k) => props.state.ganttEndDateField.set(k)}
        onOpenRow={(rec) => props.ctrl.openRowDrawer(rec)}
        onMoveKanbanCard={(rec, fieldKey, val) =>
          void props.ctrl.handleKanbanMoveCard(rec, fieldKey, val)
        }
        onQuickCreateRecord={(cells) => props.ctrl.handleCreateQuickRecordWithCells(cells)}
        onPatchRecordCells={async (rec, cells) => {
          const tbl = props.derived.activeTable();
          if (!tbl) return;
          await props.ctrl.patchRecordSafely(
            tbl.id,
            rec.id,
            {
              cells: cells as TableRecord["cells"],
              ...(typeof rec.version === "number" ? { expected_version: rec.version } : {}),
            },
            rec,
          );
        }}
        onSaveFormConfig={(cfg) => props.ctrl.handleSaveFormConfig(cfg)}
        onSaveDashboardConfig={(cfg) => props.ctrl.handleSaveDashboardConfig(cfg)}
        onJumpToView={(targetViewId, targetMode) => {
          if (targetViewId) {
            const hit = props.state.savedViews().find((v) => v.id === targetViewId);
            if (hit) {
              props.ctrl.handleApplySavedView(hit);
              return;
            }
          }
          props.state.viewMode.set(targetMode ?? "grid");
        }}
        onEnsureRelatedRecords={(tableId) => props.ctrl.ensureRelatedRecords(tableId)}
        onEnsureFieldOption={(field, label) =>
          props.ctrl.handleEnsureFieldOption(field, label)
        }
        onLoadMoreRecords={() => void props.ctrl.handleLoadMoreRecords()}
      />
    </>
  );
}

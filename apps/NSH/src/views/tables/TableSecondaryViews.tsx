/**
 * TableSecondaryViews.tsx — Renders the 6 non-Grid views for `TableCanvas`:
 * Kanban, Gallery, Calendar, Gantt, Form, and BI Dashboard.
 */
import type { JSX } from "nsh";
import type {
  TableCellValue,
  TableDashboardConfig,
  TableField,
  TableFormConfig,
  TableRecord,
  TableSchema,
  TableViewMode,
} from "../../lib/types";
import { TableCalendarView } from "./TableCalendarView";
import type {
  ExtendedFieldMeta,
  ExtendedTableSavedView,
  SpaceMemberOption,
} from "./tableContract";
import { TableDashboardView } from "./TableDashboardView";
import { TableFormView } from "./TableFormView";
import type { ComputedCellCacheEntry } from "./tableFormulaEngine";
import { TableGalleryView } from "./TableGalleryView";
import { TableGanttView } from "./TableGanttView";
import { TableKanbanView } from "./TableKanbanView";

export interface TableSecondaryViewsProps {
  spaceId: string;
  viewMode: () => TableViewMode;
  activeTable: () => TableSchema | null;
  tables: () => TableSchema[];
  siblingTables: () => TableSchema[];
  visibleRecords: () => TableRecord[];
  enrichedRecords: () => TableRecord[];
  fieldMetaByKey: () => Record<string, ExtendedFieldMeta>;
  relatedRecordsByTable: () => Record<string, TableRecord[]>;
  spaceMembers: () => SpaceMemberOption[];
  computedCellMap: () => Map<string, ComputedCellCacheEntry>;
  savedViews: () => ExtendedTableSavedView[];
  kanbanGroupByField: () => string | null;
  calendarDateField: () => string | null;
  ganttEndDateField: () => string | null;
  formConfig: () => TableFormConfig | null;
  dashboardConfig: () => TableDashboardConfig | null;
  viewLocked: () => boolean;
  hasMoreRecords: () => boolean;
  totalRecords: () => number;
  loadedRecordCount: () => number;
  loadingMore: () => boolean;
  onKanbanGroupByChange: (k: string | null) => void;
  onCalendarDateFieldChange: (k: string | null) => void;
  onGanttEndDateFieldChange: (k: string | null) => void;
  onOpenRow: (rec: TableRecord) => void;
  onMoveKanbanCard: (rec: TableRecord, fieldKey: string, val: string) => void;
  onQuickCreateRecord: (cells: Record<string, TableCellValue>) => Promise<boolean>;
  onPatchRecordCells: (rec: TableRecord, cells: Record<string, TableCellValue>) => Promise<void>;
  onSaveFormConfig: (next: TableFormConfig) => Promise<void>;
  onSaveDashboardConfig: (next: TableDashboardConfig) => Promise<void>;
  onJumpToView: (viewId: string | null, viewMode?: TableViewMode | null) => void;
  onEnsureRelatedRecords: (tableId: string) => void;
  onEnsureFieldOption: (field: TableField, optionLabel: string) => Promise<boolean>;
  onLoadMoreRecords: () => void;
}

export function TableSecondaryViews(props: TableSecondaryViewsProps): JSX.Element {
  return (
    <>
      <If when={props.viewMode() === "kanban" && Boolean(props.activeTable())}>
        <TableKanbanView
          table={props.activeTable()!}
          records={props.visibleRecords()}
          fieldMetaByKey={props.fieldMetaByKey()}
          groupByFieldKey={props.kanbanGroupByField()}
          hasMoreRecords={props.hasMoreRecords()}
          totalRecords={props.totalRecords()}
          loadedRecordCount={props.loadedRecordCount()}
          loadingMore={props.loadingMore()}
          onGroupByFieldChange={props.onKanbanGroupByChange}
          onOpenRow={props.onOpenRow}
          onMoveCard={props.onMoveKanbanCard}
          onQuickAddCard={props.onQuickCreateRecord}
          onLoadMoreRecords={props.onLoadMoreRecords}
        />
      </If>

      <If when={props.viewMode() === "gallery" && Boolean(props.activeTable())}>
        <TableGalleryView
          table={props.activeTable()!}
          records={props.visibleRecords()}
          fieldMetaByKey={props.fieldMetaByKey()}
          relatedRecordsByTable={props.relatedRecordsByTable()}
          spaceMembers={props.spaceMembers()}
          computedCellMap={props.computedCellMap()}
          hasMoreRecords={props.hasMoreRecords()}
          totalRecords={props.totalRecords()}
          loadedRecordCount={props.loadedRecordCount()}
          loadingMore={props.loadingMore()}
          onOpenRow={props.onOpenRow}
          onLoadMoreRecords={props.onLoadMoreRecords}
        />
      </If>

      <If when={props.viewMode() === "calendar" && Boolean(props.activeTable())}>
        <TableCalendarView
          table={props.activeTable()!}
          records={props.visibleRecords()}
          dateFieldKey={props.calendarDateField()}
          hasMoreRecords={props.hasMoreRecords()}
          totalRecords={props.totalRecords()}
          loadedRecordCount={props.loadedRecordCount()}
          loadingMore={props.loadingMore()}
          onDateFieldChange={props.onCalendarDateFieldChange}
          onOpenRow={props.onOpenRow}
          onQuickAddForDate={(_iso, cells) => props.onQuickCreateRecord(cells)}
          onLoadMoreRecords={props.onLoadMoreRecords}
        />
      </If>

      <If when={props.viewMode() === "gantt" && Boolean(props.activeTable())}>
        <TableGanttView
          table={props.activeTable()!}
          records={props.visibleRecords()}
          fieldMetaByKey={props.fieldMetaByKey()}
          startDateFieldKey={props.calendarDateField()}
          endDateFieldKey={props.ganttEndDateField()}
          hasMoreRecords={props.hasMoreRecords()}
          totalRecords={props.totalRecords()}
          loadedRecordCount={props.loadedRecordCount()}
          loadingMore={props.loadingMore()}
          onStartDateFieldChange={props.onCalendarDateFieldChange}
          onEndDateFieldChange={props.onGanttEndDateFieldChange}
          onOpenRow={props.onOpenRow}
          onPatchRecordCells={props.onPatchRecordCells}
          onLoadMoreRecords={props.onLoadMoreRecords}
        />
      </If>

      <If when={props.viewMode() === "form" && Boolean(props.activeTable())}>
        <TableFormView
          spaceId={props.spaceId}
          table={props.activeTable()!}
          siblingTables={props.siblingTables()}
          fieldMetaByKey={props.fieldMetaByKey()}
          relatedRecordsByTable={props.relatedRecordsByTable()}
          spaceMembers={props.spaceMembers()}
          formConfig={props.formConfig()}
          viewLocked={props.viewLocked()}
          onSaveFormConfig={props.onSaveFormConfig}
          onSubmitRecord={props.onQuickCreateRecord}
          onEnsureRelatedRecords={props.onEnsureRelatedRecords}
          onEnsureFieldOption={props.onEnsureFieldOption}
        />
      </If>

      <If when={props.viewMode() === "dashboard" && Boolean(props.activeTable())}>
        <TableDashboardView
          spaceId={props.spaceId}
          table={props.activeTable()!}
          tables={props.tables()}
          records={props.enrichedRecords()}
          fieldMetaByKey={props.fieldMetaByKey()}
          relatedRecordsByTable={props.relatedRecordsByTable()}
          dashboardConfig={props.dashboardConfig()}
          savedViews={props.savedViews()}
          onSaveDashboardConfig={props.onSaveDashboardConfig}
          onJumpToView={props.onJumpToView}
        />
      </If>
    </>
  );
}

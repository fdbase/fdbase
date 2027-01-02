import type {
  FormViewConfig,
  SpaceMemberSummary,
  TableFieldView,
  TableRecordView,
  TableSummary,
  TableViewKind,
} from '../../api/types';
import { TableCalendarView } from './TableCalendarView';
import { TableFormView } from './TableFormView';
import { TableGalleryView } from './TableGalleryView';
import { TableGanttView } from './TableGanttView';
import { TableKanbanView } from './TableKanbanView';
import './table-multi-views.css';

export interface TableMultiViewsProps {
  viewKind: Exclude<TableViewKind, 'grid' | 'dashboard'>;
  table: TableSummary;
  activeViewId: string | null;
  fields: TableFieldView[];
  records: TableRecordView[];
  loading: boolean;
  spaceMembers: SpaceMemberSummary[];
  memberNameMap: ReadonlyMap<string, string>;
  groupByField: string;
  onChangeGroupByField: (fieldKey: string) => void;
  dateField: string;
  onChangeDateField: (fieldKey: string) => void;
  endDateField: string;
  onChangeEndDateField: (fieldKey: string) => void;
  coverField: string;
  onChangeCoverField: (fieldKey: string) => void;
  formConfig: FormViewConfig | null;
  savingViews: boolean;
  onSaveFormConfig: (next: FormViewConfig) => Promise<boolean>;
  onRecordCreated: () => Promise<void>;
  onNotify: (msg: string) => void;
  onError: (msg: string) => void;
  onOpenRecord: (record: TableRecordView) => void;
  onMoveKanbanCard: (
    record: TableRecordView,
    groupField: TableFieldView,
    nextValue: string | null,
  ) => Promise<boolean>;
  onQuickAddInColumn: (
    groupField: TableFieldView | null,
    columnValue: string | null,
  ) => void;
}

export function TableMultiViews({
  viewKind,
  table,
  activeViewId,
  fields,
  records,
  loading,
  spaceMembers,
  memberNameMap,
  groupByField,
  onChangeGroupByField,
  dateField,
  onChangeDateField,
  endDateField,
  onChangeEndDateField,
  coverField,
  onChangeCoverField,
  formConfig,
  savingViews,
  onSaveFormConfig,
  onRecordCreated,
  onNotify,
  onError,
  onOpenRecord,
  onMoveKanbanCard,
  onQuickAddInColumn,
}: TableMultiViewsProps) {
  if (viewKind === 'form') {
    return (
      <TableFormView
        table={table}
        fields={fields}
        activeViewId={activeViewId}
        formConfig={formConfig}
        savingViews={savingViews}
        spaceMembers={spaceMembers}
        memberNameMap={memberNameMap}
        onSaveFormConfig={onSaveFormConfig}
        onRecordCreated={onRecordCreated}
        onNotify={onNotify}
        onError={onError}
      />
    );
  }

  if (loading && records.length === 0) {
    return (
      <div className="tmv-empty" role="status">
        正在加载记录…
      </div>
    );
  }

  if (viewKind === 'kanban') {
    return (
      <TableKanbanView
        fields={fields}
        records={records}
        memberNameMap={memberNameMap}
        groupByField={groupByField}
        onChangeGroupByField={onChangeGroupByField}
        onOpenRecord={onOpenRecord}
        onMoveKanbanCard={onMoveKanbanCard}
        onQuickAddInColumn={onQuickAddInColumn}
      />
    );
  }

  if (viewKind === 'calendar') {
    return (
      <TableCalendarView
        table={table}
        fields={fields}
        records={records}
        memberNameMap={memberNameMap}
        dateField={dateField}
        onChangeDateField={onChangeDateField}
        onOpenRecord={onOpenRecord}
        onNotify={onNotify}
        onError={onError}
      />
    );
  }

  if (viewKind === 'gantt') {
    return (
      <TableGanttView
        fields={fields}
        records={records}
        memberNameMap={memberNameMap}
        dateField={dateField}
        onChangeDateField={onChangeDateField}
        endDateField={endDateField}
        onChangeEndDateField={onChangeEndDateField}
        onOpenRecord={onOpenRecord}
      />
    );
  }

  return (
    <TableGalleryView
      fields={fields}
      records={records}
      memberNameMap={memberNameMap}
      coverField={coverField}
      onChangeCoverField={onChangeCoverField}
      onOpenRecord={onOpenRecord}
    />
  );
}

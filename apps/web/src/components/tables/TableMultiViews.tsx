import type {
  TableFieldView,
  TableRecordView,
  TableViewKind,
} from '../../api/types';
import { TableCalendarView } from './TableCalendarView';
import { TableGalleryView } from './TableGalleryView';
import { TableKanbanView } from './TableKanbanView';
import './table-multi-views.css';

export interface TableMultiViewsProps {
  viewKind: Exclude<TableViewKind, 'grid' | 'dashboard'>;
  fields: TableFieldView[];
  records: TableRecordView[];
  loading: boolean;
  memberNameMap: ReadonlyMap<string, string>;
  groupByField: string;
  onChangeGroupByField: (fieldKey: string) => void;
  dateField: string;
  onChangeDateField: (fieldKey: string) => void;
  coverField: string;
  onChangeCoverField: (fieldKey: string) => void;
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
  fields,
  records,
  loading,
  memberNameMap,
  groupByField,
  onChangeGroupByField,
  dateField,
  onChangeDateField,
  coverField,
  onChangeCoverField,
  onOpenRecord,
  onMoveKanbanCard,
  onQuickAddInColumn,
}: TableMultiViewsProps) {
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
        fields={fields}
        records={records}
        memberNameMap={memberNameMap}
        dateField={dateField}
        onChangeDateField={onChangeDateField}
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

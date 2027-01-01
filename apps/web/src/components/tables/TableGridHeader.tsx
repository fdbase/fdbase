import type { MouseEvent as ReactMouseEvent } from 'react';
import {
  ArrowDown,
  ArrowUp,
  MoreHorizontal,
  Pencil,
  Plus,
  Sparkles,
  Trash2,
} from 'lucide-react';
import type { FieldId, TableFieldView } from '../../api/types';
import { resolveStrongFieldType } from '../../hooks/tables/tableContract';
import type { TablesPopoverState } from '../../hooks/useTables';
import { Popover } from '../../primitives';
import { StrongFieldIcon } from './StrongFieldIcon';

export interface TableGridHeaderProps {
  fields: TableFieldView[];
  sortField: string;
  sortDir: 'asc' | 'desc';
  columnWidths: Record<FieldId, number>;
  resizingFieldId: FieldId | null;
  popover: TablesPopoverState;
  onHeaderSortClick: (fieldKey: string) => void;
  onSetHeaderMenuOpen: (fieldId: FieldId, open: boolean) => void;
  onOpenCreateField: () => void;
  onOpenEditField: (field: TableFieldView) => void;
  onOpenDeleteField: (field: TableFieldView) => void;
  onStartResize: (e: ReactMouseEvent<HTMLDivElement>, field: TableFieldView) => void;
  onBatchAiFill: (field: TableFieldView) => Promise<void>;
}

export function TableGridHeader({
  fields,
  sortField,
  sortDir,
  columnWidths,
  resizingFieldId,
  popover,
  onHeaderSortClick,
  onSetHeaderMenuOpen,
  onOpenCreateField,
  onOpenEditField,
  onOpenDeleteField,
  onStartResize,
  onBatchAiFill,
}: TableGridHeaderProps) {
  return (
    <thead>
      <tr>
        <th className="tables-col-index" scope="col">#</th>
        {fields.map((field) => {
          const colW = columnWidths[field.id] ?? field.width_px ?? 180;
          const isSorted = sortField === field.key;
          const isAiField = resolveStrongFieldType(field) === 'ai_field';
          return (
            <th
              key={field.id}
              scope="col"
              style={{ width: `${colW}px`, minWidth: `${colW}px` }}
            >
              <div className="tables-th-inner">
                <button
                  type="button"
                  className="tables-th-sort-btn"
                  onClick={() => onHeaderSortClick(field.key)}
                  title={`按 ${field.name} 排序`}
                >
                  <span className="tables-th-type-icon" aria-hidden="true">
                    <StrongFieldIcon field={field} />
                  </span>
                  <span className="tables-th-label">{field.name}</span>
                  {field.required ? <span className="tables-th-required">*</span> : null}
                  {isSorted ? (
                    <span className="tables-th-sort-indicator">
                      {sortDir === 'asc' ? (
                        <ArrowUp size={12} strokeWidth={2} />
                      ) : (
                        <ArrowDown size={12} strokeWidth={2} />
                      )}
                    </span>
                  ) : null}
                </button>

                <Popover.Root
                  open={popover.kind === 'header_menu' && popover.fieldId === field.id}
                  onOpenChange={(open) => onSetHeaderMenuOpen(field.id, open)}
                >
                  <Popover.Trigger className="tables-th-menu-btn" aria-label={`${field.name} 列设置`}>
                    <MoreHorizontal size={13} strokeWidth={1.75} />
                  </Popover.Trigger>
                  <Popover.Portal>
                    <Popover.Positioner side="bottom" align="end" sideOffset={4}>
                      <Popover.Popup className="roster-row-menu">
                        {isAiField ? (
                          <button
                            type="button"
                            className="roster-row-menu-item"
                            onClick={() => {
                              onSetHeaderMenuOpen(field.id, false);
                              void onBatchAiFill(field);
                            }}
                          >
                            <Sparkles size={13} strokeWidth={1.75} />
                            <span>批量 AI 填充本页</span>
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="roster-row-menu-item"
                          onClick={() => onOpenEditField(field)}
                        >
                          <Pencil size={13} strokeWidth={1.75} />
                          <span>编辑字段</span>
                        </button>
                        <button
                          type="button"
                          className="roster-row-menu-item is-danger"
                          onClick={() => onOpenDeleteField(field)}
                        >
                          <Trash2 size={13} strokeWidth={1.75} />
                          <span>删除字段</span>
                        </button>
                      </Popover.Popup>
                    </Popover.Positioner>
                  </Popover.Portal>
                </Popover.Root>

                <div
                  className={`tables-col-resizer${resizingFieldId === field.id ? ' is-resizing' : ''}`}
                  onMouseDown={(e) => onStartResize(e, field)}
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={`调整 ${field.name} 列宽`}
                />
              </div>
            </th>
          );
        })}
        <th className="tables-col-add-field" scope="col">
          <button
            type="button"
            className="tables-add-col-btn"
            onClick={onOpenCreateField}
            aria-label="添加字段"
            title="添加字段"
          >
            <Plus size={14} strokeWidth={1.8} />
          </button>
        </th>
      </tr>
    </thead>
  );
}

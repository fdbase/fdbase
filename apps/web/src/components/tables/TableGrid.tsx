import { useCallback, useRef, useState, type KeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Maximize2,
  MoreHorizontal,
  Pencil,
  Plus,
  Trash2,
} from 'lucide-react';
import type {
  FieldId,
  TableFieldView,
  TableRecordView,
} from '../../api/types';
import { isImeEvent } from '../../hooks/tables/tableContract';
import type { EditingCellState, TablesPopoverState } from '../../hooks/useTables';
import { Popover } from '../../primitives';
import { TableCellRenderer } from './TableCellRenderer';
import { StrongFieldIcon } from './TableFieldWidgets';

export interface TableGridProps {
  fields: TableFieldView[];
  records: TableRecordView[];
  loading: boolean;
  hasActiveSearchOrFilter: boolean;
  pageOffset: number;
  sortField: string;
  sortDir: 'asc' | 'desc';
  columnWidths: Record<FieldId, number>;
  resizingFieldId: FieldId | null;
  editingCell: EditingCellState | null;
  cellComposingRef: { current: boolean };
  popover: TablesPopoverState;
  memberNameMap: ReadonlyMap<string, string>;
  onHeaderSortClick: (fieldKey: string) => void;
  onSetHeaderMenuOpen: (fieldId: FieldId, open: boolean) => void;
  onOpenCreateField: () => void;
  onOpenEditField: (field: TableFieldView) => void;
  onOpenDeleteField: (field: TableFieldView) => void;
  onStartResize: (e: ReactMouseEvent<HTMLDivElement>, field: TableFieldView) => void;
  onPatchCell: (
    record: TableRecordView,
    field: TableFieldView,
    value: unknown,
  ) => Promise<boolean>;
  onStartEdit: (record: TableRecordView, field: TableFieldView) => void;
  onUpdateEdit: (value: string) => void;
  onCancelEdit: () => void;
  onCommitEdit: (record: TableRecordView, field: TableFieldView) => Promise<void>;
  onSetMultiSelectOpen: (cellKey: string, open: boolean) => void;
  onOpenRecord: (record: TableRecordView) => void;
  onQuickAddRow: () => Promise<void>;
}

interface FocusedCell {
  rowIdx: number;
  colIdx: number;
}

export function TableGrid({
  fields,
  records,
  loading,
  hasActiveSearchOrFilter,
  pageOffset,
  sortField,
  sortDir,
  columnWidths,
  resizingFieldId,
  editingCell,
  cellComposingRef,
  popover,
  memberNameMap,
  onHeaderSortClick,
  onSetHeaderMenuOpen,
  onOpenCreateField,
  onOpenEditField,
  onOpenDeleteField,
  onStartResize,
  onPatchCell,
  onStartEdit,
  onUpdateEdit,
  onCancelEdit,
  onCommitEdit,
  onSetMultiSelectOpen,
  onOpenRecord,
  onQuickAddRow,
}: TableGridProps) {
  const [focusedCell, setFocusedCell] = useState<FocusedCell | null>(null);
  const [addingPhase, setAddingPhase] = useState<'idle' | 'adding'>('idle');
  const gridRef = useRef<HTMLTableElement | null>(null);

  const focusDomCell = useCallback((rowIdx: number, colIdx: number) => {
    setFocusedCell({ rowIdx, colIdx });
    requestAnimationFrame(() => {
      const td = gridRef.current?.querySelector<HTMLElement>(
        `td[data-row="${rowIdx}"][data-col="${colIdx}"]`,
      );
      td?.focus();
    });
  }, []);

  const moveFocus = useCallback(
    (rowIdx: number, colIdx: number, dRow: number, dCol: number) => {
      if (records.length === 0 || fields.length === 0) return;
      const nextRow = Math.max(0, Math.min(records.length - 1, rowIdx + dRow));
      const nextCol = Math.max(0, Math.min(fields.length - 1, colIdx + dCol));
      focusDomCell(nextRow, nextCol);
    },
    [fields.length, focusDomCell, records.length],
  );

  const handleCellKeyDown = useCallback(
    (
      e: KeyboardEvent<HTMLTableCellElement>,
      rowIdx: number,
      colIdx: number,
      record: TableRecordView,
      field: TableFieldView,
    ) => {
      if (isImeEvent(e, cellComposingRef)) return;
      // If currently editing this cell, let the input handle keys
      if (
        editingCell?.recordId === record.id &&
        editingCell?.fieldKey === field.key
      ) {
        return;
      }

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        moveFocus(rowIdx, colIdx, 1, 0);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        moveFocus(rowIdx, colIdx, -1, 0);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        moveFocus(rowIdx, colIdx, 0, 1);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        moveFocus(rowIdx, colIdx, 0, -1);
      } else if (e.key === 'Tab') {
        e.preventDefault();
        moveFocus(rowIdx, colIdx, 0, e.shiftKey ? -1 : 1);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        onStartEdit(record, field);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        setFocusedCell(null);
      }
    },
    [cellComposingRef, editingCell, moveFocus, onStartEdit],
  );

  const handleQuickAddClick = async () => {
    if (addingPhase === 'adding') return;
    setAddingPhase('adding');
    try {
      await onQuickAddRow();
    } finally {
      setAddingPhase('idle');
    }
  };

  return (
    <div className="tables-grid-scroll">
      <table ref={gridRef} className="tables-grid">
        <thead>
          <tr>
            <th className="tables-col-index" scope="col">
              #
            </th>
            {fields.map((field) => {
              const colW = columnWidths[field.id] ?? field.width_px ?? 180;
              const isSorted = sortField === field.key;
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
                      {field.required ? (
                        <span className="tables-th-required">*</span>
                      ) : null}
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
                      open={
                        popover.kind === 'header_menu' &&
                        popover.fieldId === field.id
                      }
                      onOpenChange={(open) =>
                        onSetHeaderMenuOpen(field.id, open)
                      }
                    >
                      <Popover.Trigger
                        className="tables-th-menu-btn"
                        aria-label={`${field.name} 列设置`}
                      >
                        <MoreHorizontal size={13} strokeWidth={1.75} />
                      </Popover.Trigger>
                      <Popover.Portal>
                        <Popover.Positioner
                          side="bottom"
                          align="end"
                          sideOffset={4}
                        >
                          <Popover.Popup className="roster-row-menu">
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

        <tbody>
          {loading && records.length === 0 ? (
            <tr className="tables-grid-empty-row">
              <td colSpan={fields.length + 2}>正在加载记录…</td>
            </tr>
          ) : records.length === 0 ? (
            <tr className="tables-grid-empty-row">
              <td colSpan={fields.length + 2}>
                {hasActiveSearchOrFilter
                  ? '当前筛选条件下没有匹配的记录'
                  : '暂无记录'}
              </td>
            </tr>
          ) : (
            records.map((rec, rowIdx) => (
              <tr key={rec.id}>
                <td className="tables-cell-index">
                  <button
                    type="button"
                    className="tables-row-expand-btn"
                    onClick={() => onOpenRecord(rec)}
                    aria-label={`查看第 ${pageOffset + rowIdx + 1} 行详情`}
                    title="展开记录详情"
                  >
                    <span className="tables-row-num tabular-nums">
                      {pageOffset + rowIdx + 1}
                    </span>
                    <span className="tables-row-expand-icon">
                      <Maximize2 size={12} strokeWidth={1.85} />
                    </span>
                  </button>
                </td>
                {fields.map((field, colIdx) => {
                  const isFocused =
                    focusedCell?.rowIdx === rowIdx &&
                    focusedCell?.colIdx === colIdx;
                  return (
                    <td
                      key={field.id}
                      tabIndex={0}
                      data-row={rowIdx}
                      data-col={colIdx}
                      className={isFocused ? 'is-focused-cell' : undefined}
                      onFocus={() => setFocusedCell({ rowIdx, colIdx })}
                      onKeyDown={(e) =>
                        handleCellKeyDown(e, rowIdx, colIdx, rec, field)
                      }
                    >
                      <TableCellRenderer
                        record={rec}
                        field={field}
                        editingCell={editingCell}
                        cellComposingRef={cellComposingRef}
                        popover={popover}
                        memberNameMap={memberNameMap}
                        onPatchCell={onPatchCell}
                        onStartEdit={onStartEdit}
                        onUpdateEdit={onUpdateEdit}
                        onCancelEdit={onCancelEdit}
                        onCommitEdit={onCommitEdit}
                        onSetMultiSelectOpen={onSetMultiSelectOpen}
                        onOpenRecord={onOpenRecord}
                        onNavigateAfterCommit={(dir) => {
                          if (dir === 'down') moveFocus(rowIdx, colIdx, 1, 0);
                          else if (dir === 'right')
                            moveFocus(rowIdx, colIdx, 0, 1);
                          else moveFocus(rowIdx, colIdx, 0, -1);
                        }}
                      />
                    </td>
                  );
                })}
                <td className="tables-cell-spacer" />
              </tr>
            ))
          )}

          {/* Quick-Add Row Footer inside Grid */}
          <tr className="tables-quick-add-row">
            <td colSpan={fields.length + 2}>
              <button
                type="button"
                className="tables-quick-add-btn"
                disabled={addingPhase === 'adding'}
                onClick={() => void handleQuickAddClick()}
              >
                <Plus size={13} strokeWidth={2} />
                <span>
                  {addingPhase === 'adding' ? '正在新建行…' : '新建行'}
                </span>
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import {
  ChevronDown,
  ChevronRight,
  CornerDownRight,
  Maximize2,
  Plus,
  Unlink,
} from 'lucide-react';
import type {
  FieldId,
  TableFieldView,
  TableRecordView,
} from '../../api/types';
import { buildHierarchyRows, isImeEvent } from '../../hooks/tables/tableContract';
import type { EditingCellState, TablesPopoverState } from '../../hooks/useTables';
import { TableCellRenderer } from './TableCellRenderer';
import { TableGridHeader } from './TableGridHeader';

export interface TableGridProps {
  fields: TableFieldView[];
  records: TableRecordView[];
  loading: boolean;
  hasActiveSearchOrFilter: boolean;
  hierarchyEnabled: boolean;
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
  onPatchCell: (record: TableRecordView, field: TableFieldView, value: unknown) => Promise<boolean>;
  onStartEdit: (record: TableRecordView, field: TableFieldView) => void;
  onUpdateEdit: (value: string) => void;
  onCancelEdit: () => void;
  onCommitEdit: (record: TableRecordView, field: TableFieldView) => Promise<void>;
  onSetMultiSelectOpen: (cellKey: string, open: boolean) => void;
  onOpenRecord: (record: TableRecordView) => void;
  onQuickAddRow: () => Promise<void>;
  onAddChildRecord: (parentRecordId: string) => void;
  onClearParentRecord: (record: TableRecordView) => Promise<void>;
  onTriggerButton: (record: TableRecordView, field: TableFieldView) => Promise<void>;
  onAiFillCell: (record: TableRecordView, field: TableFieldView) => Promise<void>;
  onBatchAiFill: (field: TableFieldView) => Promise<void>;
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
  hierarchyEnabled,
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
  onAddChildRecord,
  onClearParentRecord,
  onTriggerButton,
  onAiFillCell,
  onBatchAiFill,
}: TableGridProps) {
  const [focusedCell, setFocusedCell] = useState<FocusedCell | null>(null);
  const [addingPhase, setAddingPhase] = useState<'idle' | 'adding'>('idle');
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());
  const gridRef = useRef<HTMLTableElement | null>(null);

  const displayRows = useMemo(() => {
    if (!hierarchyEnabled) {
      return records.map((record) => ({
        record,
        depth: 0,
        hasChildren: false,
        childCount: 0,
        isCollapsed: false,
      }));
    }
    return buildHierarchyRows(records, collapsedIds);
  }, [collapsedIds, hierarchyEnabled, records]);

  const toggleCollapseNode = useCallback((recordId: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(recordId)) next.delete(recordId);
      else next.add(recordId);
      return next;
    });
  }, []);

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
      if (displayRows.length === 0 || fields.length === 0) return;
      const nextRow = Math.max(0, Math.min(displayRows.length - 1, rowIdx + dRow));
      const nextCol = Math.max(0, Math.min(fields.length - 1, colIdx + dCol));
      focusDomCell(nextRow, nextCol);
    },
    [displayRows.length, fields.length, focusDomCell],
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
      if (editingCell?.recordId === record.id && editingCell?.fieldKey === field.key) return;

      if (e.key === 'ArrowDown') { e.preventDefault(); moveFocus(rowIdx, colIdx, 1, 0); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); moveFocus(rowIdx, colIdx, -1, 0); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); moveFocus(rowIdx, colIdx, 0, 1); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); moveFocus(rowIdx, colIdx, 0, -1); }
      else if (e.key === 'Tab') { e.preventDefault(); moveFocus(rowIdx, colIdx, 0, e.shiftKey ? -1 : 1); }
      else if (e.key === 'Enter') { e.preventDefault(); onStartEdit(record, field); }
      else if (e.key === 'Escape') { e.preventDefault(); setFocusedCell(null); }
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
        <TableGridHeader
          fields={fields}
          sortField={sortField}
          sortDir={sortDir}
          columnWidths={columnWidths}
          resizingFieldId={resizingFieldId}
          popover={popover}
          onHeaderSortClick={onHeaderSortClick}
          onSetHeaderMenuOpen={onSetHeaderMenuOpen}
          onOpenCreateField={onOpenCreateField}
          onOpenEditField={onOpenEditField}
          onOpenDeleteField={onOpenDeleteField}
          onStartResize={onStartResize}
          onBatchAiFill={onBatchAiFill}
        />

        <tbody>
          {loading && displayRows.length === 0 ? (
            <tr className="tables-grid-empty-row">
              <td colSpan={fields.length + 2}>正在加载记录…</td>
            </tr>
          ) : displayRows.length === 0 ? (
            <tr className="tables-grid-empty-row">
              <td colSpan={fields.length + 2}>
                {hasActiveSearchOrFilter ? '当前筛选条件下没有匹配的记录' : '暂无记录'}
              </td>
            </tr>
          ) : (
            displayRows.map((rowItem, rowIdx) => {
              const { record: rec, depth, hasChildren, isCollapsed } = rowItem;
              return (
                <tr key={rec.id}>
                  <td className="tables-cell-index">
                    <button
                      type="button"
                      className="tables-row-expand-btn"
                      onClick={() => onOpenRecord(rec)}
                      aria-label={`查看第 ${pageOffset + rowIdx + 1} 行详情`}
                      title="展开记录详情"
                    >
                      <span className="tables-row-num tabular-nums">{pageOffset + rowIdx + 1}</span>
                      <span className="tables-row-expand-icon">
                        <Maximize2 size={12} strokeWidth={1.85} />
                      </span>
                    </button>
                  </td>
                  {fields.map((field, colIdx) => {
                    const isFocused = focusedCell?.rowIdx === rowIdx && focusedCell?.colIdx === colIdx;
                    const isFirstHierarchyCol = hierarchyEnabled && colIdx === 0;
                    return (
                      <td
                        key={field.id}
                        tabIndex={0}
                        data-row={rowIdx}
                        data-col={colIdx}
                        className={isFocused ? 'is-focused-cell' : undefined}
                        onFocus={() => setFocusedCell({ rowIdx, colIdx })}
                        onKeyDown={(e) => handleCellKeyDown(e, rowIdx, colIdx, rec, field)}
                      >
                        <div
                          className={isFirstHierarchyCol ? 'tfc-tree-cell' : undefined}
                          style={isFirstHierarchyCol ? ({ '--tree-depth': depth } as CSSProperties) : undefined}
                        >
                          {isFirstHierarchyCol ? (
                            <div className="tfc-tree-controls">
                              {hasChildren ? (
                                <button
                                  type="button"
                                  className="tfc-tree-caret"
                                  aria-label={isCollapsed ? '展开子记录' : '折叠子记录'}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    toggleCollapseNode(rec.id);
                                  }}
                                >
                                  {isCollapsed ? (
                                    <ChevronRight size={12} strokeWidth={2} />
                                  ) : (
                                    <ChevronDown size={12} strokeWidth={2} />
                                  )}
                                </button>
                              ) : (
                                <span className="tfc-tree-caret-spacer" />
                              )}
                            </div>
                          ) : null}

                          <div className={isFirstHierarchyCol ? 'tfc-tree-cell-main' : undefined}>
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
                              onTriggerButton={onTriggerButton}
                              onAiFillCell={onAiFillCell}
                              onNavigateAfterCommit={(dir) => {
                                if (dir === 'down') moveFocus(rowIdx, colIdx, 1, 0);
                                else if (dir === 'right') moveFocus(rowIdx, colIdx, 0, 1);
                                else moveFocus(rowIdx, colIdx, 0, -1);
                              }}
                            />
                          </div>

                          {isFirstHierarchyCol ? (
                            <div className="tfc-tree-row-actions">
                              <button
                                type="button"
                                className="tfc-tree-action-btn"
                                title="添加子记录"
                                aria-label="添加子记录"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onAddChildRecord(rec.id);
                                }}
                              >
                                <CornerDownRight size={11} strokeWidth={1.9} />
                              </button>
                              {rec.parent_record_id ? (
                                <button
                                  type="button"
                                  className="tfc-tree-action-btn"
                                  title="移出层级"
                                  aria-label="移出层级"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void onClearParentRecord(rec);
                                  }}
                                >
                                  <Unlink size={11} strokeWidth={1.9} />
                                </button>
                              ) : null}
                            </div>
                          ) : null}
                        </div>
                      </td>
                    );
                  })}
                  <td className="tables-cell-spacer" />
                </tr>
              );
            })
          )}

          <tr className="tables-quick-add-row">
            <td colSpan={fields.length + 2}>
              <button
                type="button"
                className="tables-quick-add-btn"
                disabled={addingPhase === 'adding'}
                onClick={() => void handleQuickAddClick()}
              >
                <Plus size={13} strokeWidth={2} />
                <span>{addingPhase === 'adding' ? '正在新建行…' : '新建行'}</span>
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

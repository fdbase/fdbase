import { useMemo, useState, type DragEvent } from 'react';
import { FileText, Plus } from 'lucide-react';
import type { TableFieldView, TableRecordView } from '../../api/types';
import {
  buildKanbanColumns,
  formatCellDisplay,
  resolveStrongFieldType,
} from '../../hooks/tables/tableContract';
import { Select } from '../../primitives';

export interface TableKanbanViewProps {
  fields: TableFieldView[];
  records: TableRecordView[];
  memberNameMap: ReadonlyMap<string, string>;
  groupByField: string;
  onChangeGroupByField: (fieldKey: string) => void;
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

function getCardTitle(
  record: TableRecordView,
  fields: TableFieldView[],
  memberNameMap: ReadonlyMap<string, string>,
): string {
  const firstText = fields.find((f) => resolveStrongFieldType(f) === 'text');
  if (firstText) {
    const val = formatCellDisplay(firstText, record.data[firstText.key], memberNameMap).trim();
    if (val) return val;
  }
  for (const field of fields) {
    const formatted = formatCellDisplay(field, record.data[field.key], memberNameMap).trim();
    if (formatted) return formatted;
  }
  return `记录 ${record.id.slice(0, 8)}`;
}

function stripSnippet(md?: string): string {
  if (!md) return '';
  return md
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_`~>]/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

export function TableKanbanView({
  fields,
  records,
  memberNameMap,
  groupByField,
  onChangeGroupByField,
  onOpenRecord,
  onMoveKanbanCard,
  onQuickAddInColumn,
}: TableKanbanViewProps) {
  const [draggingRecordId, setDraggingRecordId] = useState<string | null>(null);
  const [dropTargetColKey, setDropTargetColKey] = useState<string | null>(null);

  const groupableFields = useMemo(
    () =>
      fields.filter((f) => {
        const strong = resolveStrongFieldType(f);
        return strong === 'select' || strong === 'text';
      }),
    [fields],
  );

  const kanbanData = useMemo(
    () => buildKanbanColumns(fields, records, groupByField || null),
    [fields, groupByField, records],
  );

  const firstTextKey = fields.find((f) => resolveStrongFieldType(f) === 'text')?.key;
  const previewFields = fields
    .filter((f) => f.key !== firstTextKey && f.key !== kanbanData.groupField?.key)
    .slice(0, 3);

  const canDragDrop = Boolean(
    kanbanData.groupField &&
      (resolveStrongFieldType(kanbanData.groupField) === 'select' ||
        resolveStrongFieldType(kanbanData.groupField) === 'text'),
  );

  const handleCardDragStart = (e: DragEvent<HTMLButtonElement>, rec: TableRecordView) => {
    if (!canDragDrop) return;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', rec.id);
    setDraggingRecordId(rec.id);
  };

  const handleCardDragEnd = () => {
    setDraggingRecordId(null);
    setDropTargetColKey(null);
  };

  const handleColumnDragOver = (e: DragEvent<HTMLElement>, colKey: string) => {
    if (!canDragDrop) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (dropTargetColKey !== colKey) setDropTargetColKey(colKey);
  };

  const handleColumnDrop = (
    e: DragEvent<HTMLElement>,
    colKey: string,
    isUnassigned?: boolean,
  ) => {
    e.preventDefault();
    setDropTargetColKey(null);
    setDraggingRecordId(null);
    if (!canDragDrop || !kanbanData.groupField) return;
    const recordId = e.dataTransfer.getData('text/plain') || draggingRecordId;
    if (!recordId) return;
    const rec = records.find((r) => r.id === recordId);
    if (!rec) return;

    const nextValue = isUnassigned ? null : colKey;
    const currentRaw = rec.data[kanbanData.groupField.key];
    const currentVal =
      typeof currentRaw === 'string' && currentRaw.trim() ? currentRaw.trim() : null;
    if (currentVal === nextValue) return;
    void onMoveKanbanCard(rec, kanbanData.groupField, nextValue);
  };

  return (
    <div className="tmv-view-shell">
      <div className="tmv-subbar">
        <div className="tmv-subbar-left">
          <span className="tmv-subbar-label">分组字段</span>
          <Select
            className="tmv-subbar-select"
            ariaLabel="看板分组字段"
            value={kanbanData.groupField?.key ?? ''}
            onChange={onChangeGroupByField}
            options={
              groupableFields.length > 0
                ? groupableFields.map((f) => ({ value: f.key, label: f.name }))
                : [{ value: '', label: '无可用分组字段' }]
            }
          />
        </div>
        <span className="tmv-subbar-hint">
          {canDragDrop ? '支持拖拽卡片跨列流转' : '添加单选或文本字段以启用看板分组'}
        </span>
      </div>

      <div className="tmv-scroll tmv-kanban-scroll">
        <div className="tmv-kanban-board" role="region" aria-label="看板视图">
          {kanbanData.columns.map((col) => {
            const isDropActive = dropTargetColKey === col.key;
            return (
              <section
                key={col.key}
                className={`tmv-kanban-col${isDropActive ? ' is-drop-target' : ''}`}
                onDragOver={(e) => handleColumnDragOver(e, col.key)}
                onDragLeave={() => {
                  if (dropTargetColKey === col.key) setDropTargetColKey(null);
                }}
                onDrop={(e) => handleColumnDrop(e, col.key, col.isUnassigned)}
              >
                <header className="tmv-kanban-col-head">
                  <span className="tmv-kanban-col-title">{col.label}</span>
                  <span className="tmv-count-pill tabular-nums">{col.items.length}</span>
                </header>

                <div className="tmv-kanban-col-body">
                  {col.items.length === 0 ? (
                    <div className="tmv-kanban-col-empty">
                      {isDropActive ? '松开移动到此列' : '暂无记录'}
                    </div>
                  ) : (
                    col.items.map((rec) => {
                      const title = getCardTitle(rec, fields, memberNameMap);
                      const snippet = stripSnippet(rec.body_markdown);
                      return (
                        <button
                          key={rec.id}
                          type="button"
                          draggable={canDragDrop}
                          onDragStart={(e) => handleCardDragStart(e, rec)}
                          onDragEnd={handleCardDragEnd}
                          className={`tmv-card press${draggingRecordId === rec.id ? ' is-dragging' : ''}`}
                          onClick={() => onOpenRecord(rec)}
                        >
                          <span className="tmv-card-title">{title}</span>
                          {previewFields.length > 0 ? (
                            <div className="tmv-card-props">
                              {previewFields.map((f) => {
                                const formatted = formatCellDisplay(f, rec.data[f.key], memberNameMap);
                                if (!formatted) return null;
                                return (
                                  <span key={f.id} className="tmv-card-prop">
                                    <span className="tmv-card-prop-label">{f.name}</span>
                                    <span className="tmv-card-prop-val tabular-nums">{formatted}</span>
                                  </span>
                                );
                              })}
                            </div>
                          ) : null}
                          {snippet ? (
                            <span className="tmv-card-snippet">
                              <FileText size={11} strokeWidth={1.75} aria-hidden="true" />
                              <span>{snippet}</span>
                            </span>
                          ) : null}
                        </button>
                      );
                    })
                  )}
                </div>

                <button
                  type="button"
                  className="tmv-kanban-add-btn"
                  onClick={() =>
                    onQuickAddInColumn(kanbanData.groupField, col.isUnassigned ? null : col.key)
                  }
                >
                  <Plus size={13} strokeWidth={1.9} />
                  <span>添加卡片</span>
                </button>
              </section>
            );
          })}
        </div>
      </div>
    </div>
  );
}

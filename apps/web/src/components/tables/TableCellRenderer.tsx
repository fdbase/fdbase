import type { ReactNode } from 'react';
import { Check, ExternalLink, Pencil } from 'lucide-react';
import type { StrongFieldType, TableFieldView, TableRecordView } from '../../api/types';
import {
  extractMemberPills,
  extractRelationPills,
  formatCellDisplay,
  getSelectOptions,
  isImeEvent,
  isSafeExternalHref,
  parseDateRangeValue,
  resolveStrongFieldType,
} from '../../hooks/tables/tableContract';
import type { EditingCellState, TablesPopoverState } from '../../hooks/useTables';
import { Popover, Select } from '../../primitives';
import { TableCellFeishuRenderer } from './TableCellFeishuRenderers';

export interface TableCellRendererProps {
  record: TableRecordView;
  field: TableFieldView;
  editingCell: EditingCellState | null;
  cellComposingRef: { current: boolean };
  popover: TablesPopoverState;
  memberNameMap: ReadonlyMap<string, string>;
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
  onTriggerButton?: (record: TableRecordView, field: TableFieldView) => Promise<void>;
  onAiFillCell?: (record: TableRecordView, field: TableFieldView) => Promise<void>;
  onNavigateAfterCommit?: (direction: 'down' | 'right' | 'left') => void;
}

const FEISHU_EXTENDED_CELL_TYPES = new Set<StrongFieldType>([
  'formula', 'rollup', 'lookup', 'created_time', 'updated_time', 'created_by', 'updated_by',
  'auto_number', 'button', 'ai_field', 'currency', 'progress', 'rating', 'phone', 'barcode',
  'location', 'attachment', 'stage', 'group', 'bi_relation',
]);

export function TableCellRenderer({
  record,
  field,
  editingCell,
  cellComposingRef,
  popover,
  memberNameMap,
  onPatchCell,
  onStartEdit,
  onUpdateEdit,
  onCancelEdit,
  onCommitEdit,
  onSetMultiSelectOpen,
  onOpenRecord,
  onTriggerButton,
  onAiFillCell,
  onNavigateAfterCommit,
}: TableCellRendererProps): ReactNode {
  const raw = record.data[field.key];
  const strong = resolveStrongFieldType(field);
  const isEditing =
    editingCell?.recordId === record.id && editingCell?.fieldKey === field.key;

  // Active inline editor (text, number, currency, progress, date, url, email, phone, barcode, group, ai_field)
  if (isEditing) {
    const isNumericInput =
      strong === 'number' || strong === 'currency' || strong === 'progress';
    const inputType = strong === 'date' ? 'date' : 'text';
    return (
      <div className="tables-cell is-editing">
        <input
          type={inputType}
          inputMode={isNumericInput ? 'decimal' : undefined}
          className={`tables-cell-input${isNumericInput ? ' is-number' : ''}`}
          value={editingCell?.value ?? ''}
          autoFocus
          onChange={(e) => onUpdateEdit(e.target.value)}
          onCompositionStart={() => {
            cellComposingRef.current = true;
          }}
          onCompositionEnd={() => {
            cellComposingRef.current = false;
          }}
          onBlur={() => {
            if (!cellComposingRef.current) {
              void onCommitEdit(record, field);
            }
          }}
          onKeyDown={(e) => {
            if (isImeEvent(e, cellComposingRef)) return;
            if (e.key === 'Enter') {
              e.preventDefault();
              void onCommitEdit(record, field).then(() => {
                onNavigateAfterCommit?.('down');
              });
            } else if (e.key === 'Tab') {
              e.preventDefault();
              const dir = e.shiftKey ? 'left' : 'right';
              void onCommitEdit(record, field).then(() => {
                onNavigateAfterCommit?.(dir);
              });
            } else if (e.key === 'Escape') {
              e.preventDefault();
              onCancelEdit();
            }
          }}
        />
      </div>
    );
  }

  // Delegate extended Feishu + computed + system types
  if (FEISHU_EXTENDED_CELL_TYPES.has(strong)) {
    return (
      <TableCellFeishuRenderer
        record={record}
        field={field}
        memberNameMap={memberNameMap}
        onPatchCell={onPatchCell}
        onStartEdit={onStartEdit}
        onOpenRecord={onOpenRecord}
        onTriggerButton={onTriggerButton}
        onAiFillCell={onAiFillCell}
      />
    );
  }

  // W20 date_range pill
  if (strong === 'date_range') {
    const dr = parseDateRangeValue(raw);
    const label = dr ? (dr.end ? `${dr.start} ~ ${dr.end}` : dr.start) : '';
    return (
      <button
        type="button"
        className="tables-cell is-interactive-pill"
        onClick={() => onOpenRecord(record)}
        title={label ? `${label}（点击编辑日期范围）` : '点击设置日期范围'}
      >
        {label ? (
          <span className="tables-pill tabular-nums">{label}</span>
        ) : (
          <span className="tables-cell-placeholder">—</span>
        )}
      </button>
    );
  }

  // W20 member pills
  if (strong === 'member') {
    const pills = extractMemberPills(raw, memberNameMap);
    return (
      <button
        type="button"
        className="tables-cell is-interactive-pill"
        onClick={() => onOpenRecord(record)}
        title={pills.map((p) => p.label).join(', ') || '点击指定成员'}
      >
        <div className="tables-pill-list">
          {pills.length > 0 ? (
            pills.map((p) => (
              <span key={p.id} className="tables-pill">
                {p.label}
              </span>
            ))
          ) : (
            <span className="tables-cell-placeholder">—</span>
          )}
        </div>
      </button>
    );
  }

  // W20 relation pills
  if (strong === 'relation') {
    const pills = extractRelationPills(raw);
    return (
      <button
        type="button"
        className="tables-cell is-interactive-pill"
        onClick={() => onOpenRecord(record)}
        title={pills.map((p) => p.label).join(', ') || '关联记录'}
      >
        <div className="tables-pill-list">
          {pills.length > 0 ? (
            pills.map((p) => (
              <span key={p.id} className="tables-pill is-relation">
                {p.label}
              </span>
            ))
          ) : (
            <span className="tables-cell-placeholder">—</span>
          )}
        </div>
      </button>
    );
  }

  // Boolean checkbox
  if (strong === 'boolean') {
    const checked = Boolean(raw);
    return (
      <div
        className="tables-cell is-boolean"
        onClick={() => void onPatchCell(record, field, !checked)}
      >
        <button
          type="button"
          className={`tables-bool-toggle${checked ? ' is-checked' : ''}`}
          aria-label={`${field.name}: ${checked ? '已勾选' : '未勾选'}`}
          aria-pressed={checked}
          onClick={(e) => {
            e.stopPropagation();
            void onPatchCell(record, field, !checked);
          }}
        >
          {checked ? <Check size={12} strokeWidth={2.5} /> : null}
        </button>
      </div>
    );
  }

  // Select dropdown
  if (strong === 'select') {
    const options = getSelectOptions(field);
    const current = typeof raw === 'string' ? raw : '';
    const extraMissing =
      current && !options.some((opt) => opt.label === current)
        ? [{ value: current, label: current }]
        : [];
    return (
      <div className="tables-cell">
        <Select
          className="tables-cell-select"
          ariaLabel={field.name}
          value={current}
          onChange={(nextRaw) => {
            const nextVal = nextRaw.trim();
            void onPatchCell(record, field, nextVal || null);
          }}
          options={[
            { value: '', label: '—' },
            ...options.map((opt) => ({ value: opt.label, label: opt.label })),
            ...extraMissing,
          ]}
        />
      </div>
    );
  }

  // Multi-select popover
  if (strong === 'multi_select') {
    const options = getSelectOptions(field);
    const selected = Array.isArray(raw)
      ? raw.filter((v): v is string => typeof v === 'string')
      : [];
    const cellKey = `${record.id}:${field.key}`;
    return (
      <Popover.Root
        open={popover.kind === 'multi_select' && popover.cellKey === cellKey}
        onOpenChange={(open) => onSetMultiSelectOpen(cellKey, open)}
      >
        <Popover.Trigger
          className="tables-cell"
          aria-label={`编辑 ${field.name}`}
        >
          <div className="tables-pill-list">
            {selected.length > 0 ? (
              selected.map((tag) => (
                <span key={tag} className="tables-pill">
                  {tag}
                </span>
              ))
            ) : (
              <span className="tables-cell-placeholder">—</span>
            )}
          </div>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Positioner side="bottom" align="start" sideOffset={4}>
            <Popover.Popup className="tables-multiselect-popover">
              {options.length === 0 ? (
                <span className="tables-dialog-hint">
                  请在列设置中添加可选项
                </span>
              ) : (
                options.map((opt) => {
                  const active = selected.includes(opt.label);
                  return (
                    <button
                      key={opt.label}
                      type="button"
                      className={`tables-multiselect-option${active ? ' is-selected' : ''}`}
                      onClick={() => {
                        const next = active
                          ? selected.filter((item) => item !== opt.label)
                          : [...selected, opt.label];
                        void onPatchCell(record, field, next);
                      }}
                    >
                      <span>{opt.label}</span>
                      {active ? <Check size={13} strokeWidth={2.2} /> : null}
                    </button>
                  );
                })
              )}
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
    );
  }

  const displayText = formatCellDisplay(field, raw, memberNameMap);

  // URL / Email: clickable link + edit button
  if ((strong === 'url' || strong === 'email') && displayText) {
    const safeHref = isSafeExternalHref(displayText, strong);
    return (
      <div
        className="tables-cell is-link-cell"
        onDoubleClick={() => onStartEdit(record, field)}
      >
        {safeHref ? (
          <a
            href={safeHref}
            target={strong === 'url' ? '_blank' : undefined}
            rel={strong === 'url' ? 'noopener noreferrer' : undefined}
            className="tables-cell-link"
            title={displayText}
            onClick={(e) => e.stopPropagation()}
          >
            <span className="tables-cell-link-label">{displayText}</span>
            <ExternalLink
              size={11}
              strokeWidth={1.75}
              className="tables-cell-link-icon"
              aria-hidden="true"
            />
          </a>
        ) : (
          <span
            className="tables-cell-text"
            title={displayText}
            onClick={() => onStartEdit(record, field)}
          >
            {displayText}
          </span>
        )}
        <button
          type="button"
          className="tables-cell-edit-btn"
          aria-label={`编辑 ${field.name}`}
          title="编辑"
          onClick={(e) => {
            e.stopPropagation();
            onStartEdit(record, field);
          }}
        >
          <Pencil size={11} strokeWidth={1.8} />
        </button>
      </div>
    );
  }

  return (
    <div
      className={`tables-cell${strong === 'number' ? ' is-number' : ''}`}
      onClick={() => onStartEdit(record, field)}
      onDoubleClick={() => onStartEdit(record, field)}
    >
      {displayText ? (
        <span className="tables-cell-text" title={displayText}>
          {displayText}
        </span>
      ) : (
        <span className="tables-cell-placeholder" />
      )}
    </div>
  );
}

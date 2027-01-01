import type { ReactNode } from 'react';
import { MapPin, Paperclip, Pencil, Phone, Users } from 'lucide-react';
import type { TableFieldView, TableRecordView } from '../../api/types';
import {
  extractRelationPills,
  formatCellDisplay,
  getSelectOptions,
  isImageAttachment,
  isSafeExternalHref,
  parseAttachmentList,
  parseLocationValue,
  resolveStrongFieldType,
} from '../../hooks/tables/tableContract';

export interface RichCellProps {
  record: TableRecordView;
  field: TableFieldView;
  memberNameMap: ReadonlyMap<string, string>;
  onPatchCell: (record: TableRecordView, field: TableFieldView, value: unknown) => Promise<boolean>;
  onStartEdit: (record: TableRecordView, field: TableFieldView) => void;
  onOpenRecord: (record: TableRecordView) => void;
}

export function TableCellRichRenderer({
  record,
  field,
  memberNameMap,
  onPatchCell,
  onStartEdit,
  onOpenRecord,
}: RichCellProps): ReactNode {
  const raw = record.data[field.key];
  const strong = resolveStrongFieldType(field);

  if (strong === 'phone') {
    const displayText = formatCellDisplay(field, raw, memberNameMap);
    const telHref = displayText ? isSafeExternalHref(displayText, 'phone') : null;
    return (
      <div
        className="tables-cell is-link-cell"
        onClick={() => { if (!displayText) onStartEdit(record, field); }}
        onDoubleClick={() => onStartEdit(record, field)}
      >
        {telHref ? (
          <a href={telHref} className="tables-cell-link" title={displayText} onClick={(e) => e.stopPropagation()}>
            <Phone size={11} strokeWidth={1.75} aria-hidden="true" />
            <span className="tables-cell-link-label tabular-nums">{displayText}</span>
          </a>
        ) : (
          <span className="tables-cell-text tabular-nums" title={displayText}>
            {displayText || <span className="tables-cell-placeholder" />}
          </span>
        )}
        <button
          type="button"
          className="tables-cell-edit-btn"
          aria-label={`编辑 ${field.name}`}
          onClick={(e) => { e.stopPropagation(); onStartEdit(record, field); }}
        >
          <Pencil size={11} strokeWidth={1.8} />
        </button>
      </div>
    );
  }

  if (strong === 'barcode') {
    const displayText = formatCellDisplay(field, raw, memberNameMap);
    return (
      <div className="tables-cell" onClick={() => onStartEdit(record, field)}>
        {displayText ? (
          <span className="tfc-barcode-badge" title={displayText}>{displayText}</span>
        ) : (
          <span className="tables-cell-placeholder" />
        )}
      </div>
    );
  }

  if (strong === 'location') {
    const loc = parseLocationValue(raw);
    const label = formatCellDisplay(field, raw, memberNameMap);
    return (
      <button type="button" className="tables-cell is-interactive-pill" onClick={() => onOpenRecord(record)} title={label || '点击编辑地理位置'}>
        {loc && label ? (
          <span className="tables-pill tfc-location-pill">
            <MapPin size={11} strokeWidth={1.8} aria-hidden="true" />
            <span>{label}</span>
          </span>
        ) : (
          <span className="tables-cell-placeholder">—</span>
        )}
      </button>
    );
  }

  if (strong === 'attachment') {
    const items = parseAttachmentList(raw);
    return (
      <button type="button" className="tables-cell is-interactive-pill" onClick={() => onOpenRecord(record)} title={items.map((a) => a.name).join(', ') || '点击上传附件'}>
        <div className="tables-pill-list">
          {items.length > 0 ? (
            items.slice(0, 3).map((item, idx) => (
              <span key={`${item.url}-${idx}`} className="tables-pill tfc-attach-pill">
                {isImageAttachment(item) ? (
                  <img src={item.url} alt={item.name} className="tfc-attach-mini-thumb" loading="lazy" />
                ) : (
                  <Paperclip size={10} strokeWidth={1.8} aria-hidden="true" />
                )}
                <span className="tfc-attach-pill-text">{item.name}</span>
              </span>
            ))
          ) : (
            <span className="tables-cell-placeholder">—</span>
          )}
          {items.length > 3 ? <span className="tables-pill tabular-nums">+{items.length - 3}</span> : null}
        </div>
      </button>
    );
  }

  if (strong === 'stage') {
    const options = getSelectOptions(field);
    const current = typeof raw === 'string' ? raw : '';
    const activeIdx = options.findIndex((o) => o.label === current);
    if (options.length === 0) {
      return (
        <div className="tables-cell" onClick={() => onOpenRecord(record)}>
          <span className="tables-cell-text">{current || '—'}</span>
        </div>
      );
    }
    return (
      <div className="tables-cell tfc-cell-stage" role="group" aria-label={field.name}>
        {options.map((opt, idx) => {
          const isCurrent = opt.label === current;
          const isPassed = activeIdx >= 0 && idx < activeIdx;
          return (
            <button
              key={opt.label}
              type="button"
              className={`tfc-cell-stage-pill${isCurrent ? ' is-current' : isPassed ? ' is-passed' : ''}`}
              title={opt.label}
              onClick={(e) => {
                e.stopPropagation();
                void onPatchCell(record, field, isCurrent ? null : opt.label);
              }}
            >
              {opt.label}
            </button>
          );
        })}
      </div>
    );
  }

  if (strong === 'group') {
    const displayText = formatCellDisplay(field, raw, memberNameMap);
    return (
      <div className="tables-cell" onClick={() => onStartEdit(record, field)}>
        {displayText ? (
          <span className="tables-pill tfc-group-pill" title={displayText}>
            <Users size={11} strokeWidth={1.8} aria-hidden="true" />
            <span>{displayText}</span>
          </span>
        ) : (
          <span className="tables-cell-placeholder">—</span>
        )}
      </div>
    );
  }

  if (strong === 'bi_relation') {
    const pills = extractRelationPills(raw);
    return (
      <button type="button" className="tables-cell is-interactive-pill" onClick={() => onOpenRecord(record)} title={pills.map((p) => p.label).join(', ') || '双向关联记录'}>
        <div className="tables-pill-list">
          {pills.length > 0 ? (
            pills.map((p) => <span key={p.id} className="tables-pill is-relation">⇄ {p.label}</span>)
          ) : (
            <span className="tables-cell-placeholder">—</span>
          )}
        </div>
      </button>
    );
  }

  return null;
}

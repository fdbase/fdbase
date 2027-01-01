import { useState, type ReactNode } from 'react';
import { Loader2, Play, Sparkles } from 'lucide-react';
import type { TableFieldView, TableRecordView } from '../../api/types';
import {
  formatCellDisplay,
  parseProgressPercent,
  parseRatingConfig,
  resolveStrongFieldType,
} from '../../hooks/tables/tableContract';
import { TableCellRichRenderer } from './TableCellRichRenderers';
import { RatingGlyph } from './TableFieldRatingGlyph';

export interface FeishuCellProps {
  record: TableRecordView;
  field: TableFieldView;
  memberNameMap: ReadonlyMap<string, string>;
  onPatchCell: (record: TableRecordView, field: TableFieldView, value: unknown) => Promise<boolean>;
  onStartEdit: (record: TableRecordView, field: TableFieldView) => void;
  onOpenRecord: (record: TableRecordView) => void;
  onTriggerButton?: (record: TableRecordView, field: TableFieldView) => Promise<void>;
  onAiFillCell?: (record: TableRecordView, field: TableFieldView) => Promise<void>;
}

export function TableCellFeishuRenderer({
  record,
  field,
  memberNameMap,
  onPatchCell,
  onStartEdit,
  onOpenRecord,
  onTriggerButton,
  onAiFillCell,
}: FeishuCellProps): ReactNode {
  const [busy, setBusy] = useState<'idle' | 'running'>('idle');
  const raw = record.data[field.key];
  const strong = resolveStrongFieldType(field);

  if (
    strong === 'formula' ||
    strong === 'rollup' ||
    strong === 'lookup' ||
    strong === 'created_time' ||
    strong === 'updated_time' ||
    strong === 'created_by' ||
    strong === 'updated_by' ||
    strong === 'auto_number'
  ) {
    const formatted = formatCellDisplay(field, raw, memberNameMap);
    const isErr = formatted.startsWith('#ERR');
    const prefix =
      strong === 'formula'
        ? 'fx'
        : strong === 'rollup'
          ? 'Σ'
          : strong === 'lookup'
            ? '↗'
            : strong === 'auto_number'
              ? '#'
              : null;
    return (
      <div className={`tables-cell is-computed${isErr ? ' is-error' : ''}`} title={formatted || field.name}>
        {prefix ? <span className="tables-computed-tag">{prefix}</span> : null}
        <span className={`tables-cell-text tabular-nums${strong === 'auto_number' ? ' tfc-mono-text' : ''}`}>
          {formatted || '—'}
        </span>
      </div>
    );
  }

  if (strong === 'button') {
    const label =
      typeof field.options_json?.label === 'string' && field.options_json.label.trim()
        ? field.options_json.label.trim()
        : field.name;
    return (
      <div className="tables-cell">
        <button
          type="button"
          className="tfc-cell-action-btn"
          disabled={busy === 'running' || !onTriggerButton}
          onClick={(e) => {
            e.stopPropagation();
            if (!onTriggerButton) return;
            setBusy('running');
            void onTriggerButton(record, field).finally(() => setBusy('idle'));
          }}
        >
          {busy === 'running' ? <Loader2 size={11} strokeWidth={2} className="tfc-spin" /> : <Play size={11} strokeWidth={2} />}
          <span>{label}</span>
        </button>
      </div>
    );
  }

  if (strong === 'ai_field') {
    const displayText = formatCellDisplay(field, raw, memberNameMap);
    return (
      <div className="tables-cell is-link-cell" onDoubleClick={() => onStartEdit(record, field)}>
        <span className="tables-cell-text" title={displayText || '点击编辑或 AI 填充'} onClick={() => onStartEdit(record, field)}>
          {displayText || <span className="tables-cell-placeholder">—</span>}
        </span>
        {onAiFillCell ? (
          <button
            type="button"
            className="tfc-cell-sparkle-btn"
            aria-label={`AI 填充 ${field.name}`}
            title="AI 自动填充"
            disabled={busy === 'running'}
            onClick={(e) => {
              e.stopPropagation();
              setBusy('running');
              void onAiFillCell(record, field).finally(() => setBusy('idle'));
            }}
          >
            {busy === 'running' ? <Loader2 size={11} strokeWidth={2} className="tfc-spin" /> : <Sparkles size={11} strokeWidth={1.9} />}
          </button>
        ) : null}
      </div>
    );
  }

  if (strong === 'currency') {
    const formatted = formatCellDisplay(field, raw, memberNameMap);
    return (
      <div className="tables-cell is-number" onClick={() => onStartEdit(record, field)}>
        {formatted ? <span className="tables-cell-text tabular-nums" title={formatted}>{formatted}</span> : <span className="tables-cell-placeholder" />}
      </div>
    );
  }

  if (strong === 'progress') {
    const info = parseProgressPercent(raw, field.options_json);
    return (
      <div className="tables-cell tfc-cell-progress" onClick={() => onStartEdit(record, field)} title={info ? `${info.percent}% (${info.value})` : '点击设置进度'}>
        {info ? (
          <>
            <div className="tfc-cell-progress-track">
              <div className="tfc-cell-progress-fill" style={{ width: `${info.percent}%` }} />
            </div>
            <span className="tfc-cell-progress-label tabular-nums">
              {info.showPercent ? `${info.percent}%` : info.value}
            </span>
          </>
        ) : (
          <span className="tables-cell-placeholder">—</span>
        )}
      </div>
    );
  }

  if (strong === 'rating') {
    const { max, icon } = parseRatingConfig(field.options_json);
    const current = Math.max(0, Math.min(max, Math.round(Number(raw) || 0)));
    return (
      <div className="tables-cell tfc-cell-rating" role="group" aria-label={field.name}>
        {Array.from({ length: max }, (_, idx) => {
          const score = idx + 1;
          const active = score <= current;
          return (
            <button
              key={score}
              type="button"
              className={`tfc-rating-btn is-cell${active ? ' is-filled' : ''}`}
              aria-label={`${field.name} ${score} 分`}
              onClick={(e) => {
                e.stopPropagation();
                void onPatchCell(record, field, current === score ? 0 : score);
              }}
            >
              <RatingGlyph icon={icon} filled={active} size={13} />
            </button>
          );
        })}
      </div>
    );
  }

  return (
    <TableCellRichRenderer
      record={record}
      field={field}
      memberNameMap={memberNameMap}
      onPatchCell={onPatchCell}
      onStartEdit={onStartEdit}
      onOpenRecord={onOpenRecord}
    />
  );
}

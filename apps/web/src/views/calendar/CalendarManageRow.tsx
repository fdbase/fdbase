import type { CSSProperties, KeyboardEvent } from 'react';
import { Check, Pencil, Trash2, X } from 'lucide-react';
import type { CalendarId, CalendarSummary } from '../../api/types';
import { isImeComposingKeyEvent } from '../../lib/ime';
import { ActionTooltip } from '../../primitives';
import {
  CALENDAR_COLOR_PALETTE,
  resolveCalendarColorVar,
} from './calendarHelpers';

export interface EditingCalendarDraft {
  id: CalendarId;
  name: string;
  description: string;
  timezone: string;
  color: string;
}

export interface CalendarSwatchPickerProps {
  ariaLabel: string;
  value: string;
  onChange: (color: string) => void;
}

export function CalendarSwatchPicker({
  ariaLabel,
  value,
  onChange,
}: CalendarSwatchPickerProps) {
  return (
    <div className="cal-swatch-picker" role="radiogroup" aria-label={ariaLabel}>
      {CALENDAR_COLOR_PALETTE.map((opt) => (
        <button
          key={opt.value}
          type="button"
          role="radio"
          aria-checked={value === opt.value}
          aria-label={opt.label}
          className={`cal-swatch-btn${value === opt.value ? ' is-active' : ''}`}
          style={{ '--cal-swatch': opt.cssVar } as CSSProperties}
          onClick={() => onChange(opt.value)}
        >
          {value === opt.value ? <Check size={12} strokeWidth={2.5} /> : null}
        </button>
      ))}
    </div>
  );
}

export interface CalendarManageRowProps {
  calendar: CalendarSummary;
  editing: EditingCalendarDraft | null;
  confirmDelete: boolean;
  busy: boolean;
  onStartEdit: () => void;
  onChangeEdit: (next: EditingCalendarDraft) => void;
  onCancelEdit: () => void;
  onSaveEdit: () => void;
  onRequestDelete: () => void;
  onConfirmDelete: () => void;
}

export function CalendarManageRow({
  calendar,
  editing,
  confirmDelete,
  busy,
  onStartEdit,
  onChangeEdit,
  onCancelEdit,
  onSaveEdit,
  onRequestDelete,
  onConfirmDelete,
}: CalendarManageRowProps) {
  const swatch = resolveCalendarColorVar(calendar.color);

  const handleEditEnter = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposingKeyEvent(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      onSaveEdit();
    }
  };

  if (editing && editing.id === calendar.id) {
    return (
      <div className="cal-manage-edit-card">
        <label className="cal-field">
          <span className="cal-label">日历名称</span>
          <input
            type="text"
            className="cal-input"
            value={editing.name}
            onChange={(e) => onChangeEdit({ ...editing, name: e.target.value })}
            onKeyDown={handleEditEnter}
          />
        </label>

        <div className="cal-form-row">
          <label className="cal-field">
            <span className="cal-label">时区</span>
            <input
              type="text"
              className="cal-input"
              value={editing.timezone}
              onChange={(e) =>
                onChangeEdit({ ...editing, timezone: e.target.value })
              }
            />
          </label>
          <label className="cal-field">
            <span className="cal-label">描述</span>
            <input
              type="text"
              className="cal-input"
              value={editing.description}
              onChange={(e) =>
                onChangeEdit({ ...editing, description: e.target.value })
              }
            />
          </label>
        </div>

        <div className="cal-field">
          <span className="cal-label">色标</span>
          <CalendarSwatchPicker
            ariaLabel="选择日历颜色"
            value={editing.color}
            onChange={(color) => onChangeEdit({ ...editing, color })}
          />
        </div>

        <div className="cal-dialog-footer-actions">
          <button
            type="button"
            className="cal-btn-secondary"
            onClick={onCancelEdit}
          >
            <X size={13} strokeWidth={1.75} />
            <span>取消</span>
          </button>
          <button
            type="button"
            className="cal-btn-primary"
            disabled={busy || !editing.name.trim()}
            onClick={onSaveEdit}
          >
            <Check size={13} strokeWidth={2} />
            <span>保存修改</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="cal-manage-item">
      <div className="cal-manage-item-left">
        <span
          className="cal-manage-swatch"
          aria-hidden="true"
          style={{ '--cal-swatch': swatch } as CSSProperties}
        />
        <div className="cal-manage-item-info">
          <span className="cal-manage-item-name">
            {calendar.name}
            {calendar.is_default ? '（默认）' : ''}
          </span>
          <span className="cal-manage-item-meta">
            {calendar.timezone}
            {calendar.description ? ` · ${calendar.description}` : ''}
          </span>
        </div>
      </div>

      <div className="cal-manage-item-actions">
        <ActionTooltip label="编辑日历">
          <button
            type="button"
            className="cal-icon-btn"
            aria-label={`编辑日历 ${calendar.name}`}
            onClick={onStartEdit}
          >
            <Pencil size={13} strokeWidth={1.75} />
          </button>
        </ActionTooltip>

        {!calendar.is_default ? (
          confirmDelete ? (
            <button
              type="button"
              className="cal-btn-danger"
              disabled={busy}
              onClick={onConfirmDelete}
            >
              确认删除
            </button>
          ) : (
            <ActionTooltip label="删除日历">
              <button
                type="button"
                className="cal-icon-btn"
                aria-label={`删除日历 ${calendar.name}`}
                onClick={onRequestDelete}
              >
                <Trash2 size={14} strokeWidth={1.75} />
              </button>
            </ActionTooltip>
          )
        ) : null}
      </div>
    </div>
  );
}

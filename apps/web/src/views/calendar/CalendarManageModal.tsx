import { useEffect, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { Check, Pencil, Plus, Trash2, X } from 'lucide-react';
import type {
  CalendarId,
  CalendarSummary,
  CreateCalendarRequest,
  SpaceId,
  UpdateCalendarRequest,
} from '../../api/types';
import { isImeComposingKeyEvent } from '../../lib/ime';
import { ActionTooltip, ModalDialog } from '../../primitives';
import {
  CALENDAR_COLOR_PALETTE,
  normalizeCalendarColorKey,
  resolveCalendarColorVar,
} from './calendarHelpers';

export interface CalendarManageModalProps {
  open: boolean;
  spaceId: SpaceId | null;
  calendars: readonly CalendarSummary[];
  busy: boolean;
  onClose: () => void;
  onCreateCalendar: (req: CreateCalendarRequest) => Promise<void>;
  onUpdateCalendar: (
    id: CalendarId,
    req: UpdateCalendarRequest,
  ) => Promise<void>;
  onDeleteCalendar: (id: CalendarId) => Promise<void>;
}

interface ManageFormState {
  newName: string;
  newDescription: string;
  newTimezone: string;
  newColor: string;
  confirmDeleteId: CalendarId | null;
  editing: {
    id: CalendarId;
    name: string;
    description: string;
    timezone: string;
    color: string;
  } | null;
  formError: string | null;
}

function createInitialManageState(): ManageFormState {
  return {
    newName: '',
    newDescription: '',
    newTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    newColor: 'blue',
    confirmDeleteId: null,
    editing: null,
    formError: null,
  };
}

export function CalendarManageModal({
  open,
  spaceId,
  calendars,
  busy,
  onClose,
  onCreateCalendar,
  onUpdateCalendar,
  onDeleteCalendar,
}: CalendarManageModalProps) {
  const [state, setState] = useState<ManageFormState>(createInitialManageState);

  useEffect(() => {
    if (open) {
      setState(createInitialManageState());
    }
  }, [open]);

  const handleCreate = async () => {
    if (!spaceId) return;
    const name = state.newName.trim();
    if (!name) {
      setState({ ...state, formError: '请输入日历名称' });
      return;
    }
    try {
      await onCreateCalendar({
        space_id: spaceId,
        name,
        description: state.newDescription.trim() || null,
        timezone: state.newTimezone.trim() || null,
        color: state.newColor,
      });
      setState({
        ...state,
        newName: '',
        newDescription: '',
        formError: null,
      });
    } catch (err) {
      setState({
        ...state,
        formError: err instanceof Error ? err.message : '创建日历失败',
      });
    }
  };

  const handleSaveEdit = async () => {
    if (!state.editing) return;
    const name = state.editing.name.trim();
    if (!name) {
      setState({ ...state, formError: '日历名称不能为空' });
      return;
    }
    try {
      await onUpdateCalendar(state.editing.id, {
        name,
        description: state.editing.description.trim(),
        timezone: state.editing.timezone.trim() || null,
        color: state.editing.color,
      });
      setState({ ...state, editing: null, formError: null });
    } catch (err) {
      setState({
        ...state,
        formError: err instanceof Error ? err.message : '更新日历失败',
      });
    }
  };

  const handleEnter = (
    event: KeyboardEvent<HTMLInputElement>,
    action: () => void,
  ) => {
    if (isImeComposingKeyEvent(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      action();
    }
  };

  return (
    <ModalDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      fit={false}
      className="cal-manage-dialog"
      title="管理日历"
    >
      <div className="cal-form">
        {state.formError ? (
          <div className="cal-inline-error" role="alert">
            {state.formError}
          </div>
        ) : null}

        <div className="cal-manage-list">
          {calendars.map((cal) => {
            const isEditing = state.editing?.id === cal.id;
            const swatch = resolveCalendarColorVar(cal.color);

            if (isEditing && state.editing) {
              const edit = state.editing;
              return (
                <div key={cal.id} className="cal-manage-edit-card">
                  <label className="cal-field">
                    <span className="cal-label">日历名称</span>
                    <input
                      type="text"
                      className="cal-input"
                      value={edit.name}
                      onChange={(e) =>
                        setState({
                          ...state,
                          editing: { ...edit, name: e.target.value },
                          formError: null,
                        })
                      }
                      onKeyDown={(e) =>
                        handleEnter(e, () => void handleSaveEdit())
                      }
                    />
                  </label>

                  <div className="cal-form-row">
                    <label className="cal-field">
                      <span className="cal-label">时区</span>
                      <input
                        type="text"
                        className="cal-input"
                        value={edit.timezone}
                        onChange={(e) =>
                          setState({
                            ...state,
                            editing: { ...edit, timezone: e.target.value },
                          })
                        }
                      />
                    </label>
                    <label className="cal-field">
                      <span className="cal-label">描述</span>
                      <input
                        type="text"
                        className="cal-input"
                        value={edit.description}
                        onChange={(e) =>
                          setState({
                            ...state,
                            editing: { ...edit, description: e.target.value },
                          })
                        }
                      />
                    </label>
                  </div>

                  <div className="cal-field">
                    <span className="cal-label">色标</span>
                    <div
                      className="cal-swatch-picker"
                      role="radiogroup"
                      aria-label="选择日历颜色"
                    >
                      {CALENDAR_COLOR_PALETTE.map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          role="radio"
                          aria-checked={edit.color === opt.value}
                          aria-label={opt.label}
                          className={`cal-swatch-btn${edit.color === opt.value ? ' is-active' : ''}`}
                          style={
                            { '--cal-swatch': opt.cssVar } as CSSProperties
                          }
                          onClick={() =>
                            setState({
                              ...state,
                              editing: { ...edit, color: opt.value },
                            })
                          }
                        >
                          {edit.color === opt.value ? (
                            <Check size={12} strokeWidth={2.5} />
                          ) : null}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="cal-dialog-footer-actions">
                    <button
                      type="button"
                      className="cal-btn-secondary"
                      onClick={() =>
                        setState({ ...state, editing: null, formError: null })
                      }
                    >
                      <X size={13} strokeWidth={1.75} />
                      <span>取消</span>
                    </button>
                    <button
                      type="button"
                      className="cal-btn-primary"
                      disabled={busy || !edit.name.trim()}
                      onClick={() => void handleSaveEdit()}
                    >
                      <Check size={13} strokeWidth={2} />
                      <span>保存修改</span>
                    </button>
                  </div>
                </div>
              );
            }

            return (
              <div key={cal.id} className="cal-manage-item">
                <div className="cal-manage-item-left">
                  <span
                    className="cal-manage-swatch"
                    aria-hidden="true"
                    style={{ '--cal-swatch': swatch } as CSSProperties}
                  />
                  <div className="cal-manage-item-info">
                    <span className="cal-manage-item-name">
                      {cal.name}
                      {cal.is_default ? '（默认）' : ''}
                    </span>
                    <span className="cal-manage-item-meta">
                      {cal.timezone}
                      {cal.description ? ` · ${cal.description}` : ''}
                    </span>
                  </div>
                </div>

                <div className="cal-manage-item-actions">
                  <ActionTooltip label="编辑日历">
                    <button
                      type="button"
                      className="cal-icon-btn"
                      aria-label={`编辑日历 ${cal.name}`}
                      onClick={() =>
                        setState({
                          ...state,
                          confirmDeleteId: null,
                          formError: null,
                          editing: {
                            id: cal.id,
                            name: cal.name,
                            description: cal.description ?? '',
                            timezone: cal.timezone,
                            color: normalizeCalendarColorKey(cal.color),
                          },
                        })
                      }
                    >
                      <Pencil size={13} strokeWidth={1.75} />
                    </button>
                  </ActionTooltip>

                  {!cal.is_default ? (
                    state.confirmDeleteId === cal.id ? (
                      <button
                        type="button"
                        className="cal-btn-danger"
                        disabled={busy}
                        onClick={() => void onDeleteCalendar(cal.id)}
                      >
                        确认删除
                      </button>
                    ) : (
                      <ActionTooltip label="删除日历">
                        <button
                          type="button"
                          className="cal-icon-btn"
                          aria-label={`删除日历 ${cal.name}`}
                          onClick={() =>
                            setState({ ...state, confirmDeleteId: cal.id })
                          }
                        >
                          <Trash2 size={14} strokeWidth={1.75} />
                        </button>
                      </ActionTooltip>
                    )
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>

        <div className="cal-form">
          <label className="cal-field">
            <span className="cal-label">新日历名称</span>
            <input
              type="text"
              className="cal-input"
              placeholder="例如：版本发布日历"
              value={state.newName}
              onChange={(e) =>
                setState({
                  ...state,
                  newName: e.target.value,
                  formError: null,
                })
              }
              onKeyDown={(e) => handleEnter(e, () => void handleCreate())}
            />
          </label>

          <div className="cal-form-row">
            <label className="cal-field">
              <span className="cal-label">时区</span>
              <input
                type="text"
                className="cal-input"
                value={state.newTimezone}
                onChange={(e) =>
                  setState({ ...state, newTimezone: e.target.value })
                }
              />
            </label>

            <label className="cal-field">
              <span className="cal-label">描述（可选）</span>
              <input
                type="text"
                className="cal-input"
                placeholder="日历用途"
                value={state.newDescription}
                onChange={(e) =>
                  setState({ ...state, newDescription: e.target.value })
                }
              />
            </label>
          </div>

          <div className="cal-field">
            <span className="cal-label">色标</span>
            <div
              className="cal-swatch-picker"
              role="radiogroup"
              aria-label="新日历颜色"
            >
              {CALENDAR_COLOR_PALETTE.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={state.newColor === opt.value}
                  aria-label={opt.label}
                  className={`cal-swatch-btn${state.newColor === opt.value ? ' is-active' : ''}`}
                  style={{ '--cal-swatch': opt.cssVar } as CSSProperties}
                  onClick={() => setState({ ...state, newColor: opt.value })}
                >
                  {state.newColor === opt.value ? (
                    <Check size={12} strokeWidth={2.5} />
                  ) : null}
                </button>
              ))}
            </div>
          </div>

          <button
            type="button"
            className="cal-btn-primary"
            disabled={busy || !state.newName.trim()}
            onClick={() => void handleCreate()}
          >
            <Plus size={14} strokeWidth={2} />
            <span>创建日历</span>
          </button>
        </div>
      </div>
    </ModalDialog>
  );
}

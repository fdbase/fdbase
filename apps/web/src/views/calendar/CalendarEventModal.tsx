import { useEffect, useState, type KeyboardEvent } from 'react';
import { ExternalLink, Link2, Plus, Repeat, Trash2, X } from 'lucide-react';
import type {
  CalendarEventId,
  CalendarEventStatus,
  CalendarEventSummary,
  CalendarEventTransparency,
  CalendarId,
  CreateCalendarEventRequest,
  UpdateCalendarEventRequest,
} from '../../api/types';
import { isImeComposingKeyEvent } from '../../lib/ime';
import {
  BaseSwitch,
  ModalDialog,
  Select,
  type SelectOption,
} from '../../primitives';
import {
  EVENT_STATUS_OPTIONS,
  EVENT_TRANSPARENCY_OPTIONS,
  RRULE_PRESET_OPTIONS,
  buildEventTimestamps,
  classifyRrule,
  eventToFormInputs,
  formatDateTimeCompact,
  isSupportedLinkedUri,
  parseCommaSeparatedList,
  resolveRruleValue,
  toLocalDateTimeInput,
  toggleAllDayInputs,
} from './calendarHelpers';

export interface EventModalDraft {
  editingId: CalendarEventId | null;
  sourceEvent: CalendarEventSummary | null;
  occurrenceStartsAt: string | null;
  calendarId: CalendarId;
  initialDay?: Date;
  initialHour?: number;
}

export interface CalendarEventModalProps {
  draft: EventModalDraft | null;
  calendarOptions: SelectOption[];
  busy: boolean;
  saving: boolean;
  onClose: () => void;
  onCreate: (req: CreateCalendarEventRequest) => Promise<void>;
  onUpdate: (
    id: CalendarEventId,
    req: UpdateCalendarEventRequest,
  ) => Promise<void>;
  onExcludeOccurrence: (
    id: CalendarEventId,
    occurrenceStartsAt: string,
  ) => Promise<void>;
  onDelete: (id: CalendarEventId) => Promise<void>;
  onNavigateFdbUri?: (uri: string) => void;
}

interface EventFormState {
  calendarId: CalendarId;
  title: string;
  startsAtLocal: string;
  endsAtLocal: string;
  allDay: boolean;
  rrulePreset: string;
  customRrule: string;
  location: string;
  description: string;
  status: CalendarEventStatus;
  transparency: CalendarEventTransparency;
  attendees: string[];
  attendeeInput: string;
  linkedUris: string[];
  uriInput: string;
  scope: 'series' | 'exclude_occurrence';
  deleteConfirm: boolean;
  validationError: string | null;
}

function buildInitialForm(draft: EventModalDraft): EventFormState {
  const ev = draft.sourceEvent;
  if (ev) {
    const inputs = eventToFormInputs(ev.starts_at, ev.ends_at, ev.all_day);
    const { preset, custom } = classifyRrule(ev.rrule);
    return {
      calendarId: ev.calendar_id,
      title: ev.title,
      startsAtLocal: inputs.startsAtLocal,
      endsAtLocal: inputs.endsAtLocal,
      allDay: ev.all_day,
      rrulePreset: preset,
      customRrule: custom,
      location: ev.location ?? '',
      description: ev.description ?? '',
      status: ev.status,
      transparency: ev.transparency ?? 'opaque',
      attendees: ev.attendees ?? [],
      attendeeInput: '',
      linkedUris: ev.linked_uris ?? [],
      uriInput: '',
      scope: 'series',
      deleteConfirm: false,
      validationError: null,
    };
  }

  const base = draft.initialDay
    ? new Date(
        draft.initialDay.getFullYear(),
        draft.initialDay.getMonth(),
        draft.initialDay.getDate(),
        draft.initialHour ?? 9,
        0,
        0,
      )
    : new Date();
  if (!draft.initialDay) {
    base.setMinutes(0, 0, 0);
    base.setHours(base.getHours() + 1);
  }
  const end = new Date(base.getTime() + 60 * 60 * 1000);
  return {
    calendarId: draft.calendarId,
    title: '',
    startsAtLocal: toLocalDateTimeInput(base),
    endsAtLocal: toLocalDateTimeInput(end),
    allDay: false,
    rrulePreset: '',
    customRrule: '',
    location: '',
    description: '',
    status: 'confirmed',
    transparency: 'opaque',
    attendees: [],
    attendeeInput: '',
    linkedUris: [],
    uriInput: '',
    scope: 'series',
    deleteConfirm: false,
    validationError: null,
  };
}

export function CalendarEventModal({
  draft,
  calendarOptions,
  busy,
  saving,
  onClose,
  onCreate,
  onUpdate,
  onExcludeOccurrence,
  onDelete,
  onNavigateFdbUri,
}: CalendarEventModalProps) {
  const [form, setForm] = useState<EventFormState | null>(() =>
    draft ? buildInitialForm(draft) : null,
  );

  useEffect(() => {
    setForm(draft ? buildInitialForm(draft) : null);
  }, [draft]);

  const isRecurringOccurrence = Boolean(
    draft?.editingId &&
      draft.occurrenceStartsAt &&
      draft.sourceEvent?.rrule?.trim(),
  );

  const commitAttendeeInput = () => {
    if (!form) return;
    const parsed = parseCommaSeparatedList(form.attendeeInput);
    if (parsed.length === 0) return;
    const merged = [...form.attendees];
    for (const item of parsed) {
      if (!merged.includes(item)) merged.push(item);
    }
    setForm({
      ...form,
      attendees: merged,
      attendeeInput: '',
      validationError: null,
    });
  };

  const commitUriInput = () => {
    if (!form) return;
    const trimmed = form.uriInput.trim();
    if (!trimmed) return;
    if (!isSupportedLinkedUri(trimmed)) {
      setForm({
        ...form,
        validationError: '关联链接需以 fdb://、https:// 或 http:// 开头',
      });
      return;
    }
    const merged = form.linkedUris.includes(trimmed)
      ? form.linkedUris
      : [...form.linkedUris, trimmed];
    setForm({
      ...form,
      linkedUris: merged,
      uriInput: '',
      validationError: null,
    });
  };

  const handleOpenLinkedUri = (uri: string) => {
    if (uri.startsWith('fdb://')) {
      onNavigateFdbUri?.(uri);
      onClose();
      return;
    }
    if (uri.startsWith('https://') || uri.startsWith('http://')) {
      window.open(uri, '_blank', 'noopener,noreferrer');
    }
  };

  const handleSubmit = async () => {
    if (!draft || !form) return;

    if (
      draft.editingId &&
      isRecurringOccurrence &&
      form.scope === 'exclude_occurrence' &&
      draft.occurrenceStartsAt
    ) {
      try {
        await onExcludeOccurrence(draft.editingId, draft.occurrenceStartsAt);
        onClose();
      } catch (err) {
        setForm({
          ...form,
          validationError:
            err instanceof Error ? err.message : '取消该日实例失败',
        });
      }
      return;
    }

    const title = form.title.trim();
    if (!title) {
      setForm({ ...form, validationError: '请输入日程标题' });
      return;
    }
    if (!form.calendarId) {
      setForm({ ...form, validationError: '请选择所属日历' });
      return;
    }

    const ts = buildEventTimestamps(
      form.allDay,
      form.startsAtLocal,
      form.endsAtLocal,
    );
    if ('error' in ts) {
      setForm({ ...form, validationError: ts.error });
      return;
    }

    const resolvedRrule = resolveRruleValue(form.rrulePreset, form.customRrule);
    const pendingAttendees = parseCommaSeparatedList(form.attendeeInput);
    const finalAttendees = Array.from(
      new Set([...form.attendees, ...pendingAttendees]),
    );

    let finalUris = [...form.linkedUris];
    const pendingUri = form.uriInput.trim();
    if (pendingUri) {
      if (!isSupportedLinkedUri(pendingUri)) {
        setForm({
          ...form,
          validationError: '关联链接需以 fdb://、https:// 或 http:// 开头',
        });
        return;
      }
      if (!finalUris.includes(pendingUri)) {
        finalUris = [...finalUris, pendingUri];
      }
    }

    try {
      if (draft.editingId) {
        await onUpdate(draft.editingId, {
          calendar_id: form.calendarId,
          title,
          starts_at: ts.startsAt,
          ends_at: ts.endsAt,
          all_day: form.allDay,
          rrule: resolvedRrule,
          location: form.location.trim(),
          description: form.description.trim(),
          status: form.status,
          transparency: form.transparency,
          attendees: finalAttendees,
          linked_uris: finalUris,
        });
      } else {
        await onCreate({
          calendar_id: form.calendarId,
          title,
          starts_at: ts.startsAt,
          ends_at: ts.endsAt,
          all_day: form.allDay,
          rrule: resolvedRrule,
          location: form.location.trim() || null,
          description: form.description.trim() || null,
          status: form.status,
          transparency: form.transparency,
          attendees: finalAttendees,
          linked_uris: finalUris,
        });
      }
      onClose();
    } catch (err) {
      setForm({
        ...form,
        validationError: err instanceof Error ? err.message : '保存日程失败',
      });
    }
  };

  const handleConfirmDelete = async () => {
    if (!draft?.editingId) return;
    try {
      await onDelete(draft.editingId);
      onClose();
    } catch (err) {
      if (form) {
        setForm({
          ...form,
          validationError: err instanceof Error ? err.message : '删除日程失败',
        });
      }
    }
  };

  const handleTitleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposingKeyEvent(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      void handleSubmit();
    }
  };

  const handleAttendeeKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposingKeyEvent(event)) return;
    if (event.key === 'Enter' || event.key === ',' || event.key === '，') {
      event.preventDefault();
      commitAttendeeInput();
    }
  };

  const handleUriKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposingKeyEvent(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      commitUriInput();
    }
  };

  const isExcludingOnly =
    isRecurringOccurrence && form?.scope === 'exclude_occurrence';

  return (
    <ModalDialog
      open={Boolean(draft && form)}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      fit={false}
      className="cal-event-dialog"
      title={draft?.editingId ? '编辑日程' : '新建日程'}
      footer={
        draft && form ? (
          <div className="cal-dialog-footer-split">
            <div>
              {draft.editingId ? (
                form.deleteConfirm ? (
                  <button
                    type="button"
                    className="cal-btn-danger"
                    disabled={busy}
                    onClick={() => void handleConfirmDelete()}
                  >
                    <Trash2 size={14} strokeWidth={1.75} />
                    <span>确认删除</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="cal-btn-secondary"
                    disabled={busy}
                    onClick={() => setForm({ ...form, deleteConfirm: true })}
                  >
                    <Trash2 size={14} strokeWidth={1.75} />
                    <span>删除日程</span>
                  </button>
                )
              ) : null}
            </div>
            <div className="cal-dialog-footer-actions">
              <button
                type="button"
                className="cal-btn-secondary"
                onClick={onClose}
              >
                取消
              </button>
              <button
                type="button"
                className={isExcludingOnly ? 'cal-btn-danger' : 'cal-btn-primary'}
                disabled={
                  busy ||
                  (!isExcludingOnly && (!form.title.trim() || !form.calendarId))
                }
                onClick={() => void handleSubmit()}
              >
                {saving
                  ? '保存中…'
                  : isExcludingOnly
                    ? '取消此日实例'
                    : '保存日程'}
              </button>
            </div>
          </div>
        ) : null
      }
    >
      {draft && form ? (
        <div className="cal-form">
          {form.validationError ? (
            <div className="cal-inline-error" role="alert">
              {form.validationError}
            </div>
          ) : null}

          {isRecurringOccurrence && draft.occurrenceStartsAt ? (
            <div className="cal-recurring-scope" role="radiogroup" aria-label="重复日程编辑范围">
              <div className="cal-recurring-scope-head">
                <Repeat size={13} strokeWidth={1.75} />
                <span>
                  重复日程（本次实例：
                  {formatDateTimeCompact(draft.occurrenceStartsAt, form.allDay)}）
                </span>
              </div>
              <div className="cal-recurring-scope-options">
                <button
                  type="button"
                  role="radio"
                  aria-checked={form.scope === 'series'}
                  className={`cal-scope-pill${form.scope === 'series' ? ' is-active' : ''}`}
                  onClick={() =>
                    setForm({ ...form, scope: 'series', validationError: null })
                  }
                >
                  编辑整个系列
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={form.scope === 'exclude_occurrence'}
                  className={`cal-scope-pill${form.scope === 'exclude_occurrence' ? ' is-active' : ''}`}
                  onClick={() =>
                    setForm({
                      ...form,
                      scope: 'exclude_occurrence',
                      validationError: null,
                    })
                  }
                >
                  仅取消此日实例（加入 EXDATE）
                </button>
              </div>
            </div>
          ) : null}

          {isExcludingOnly ? (
            <div className="cal-exclude-notice">
              将把本次发生时间加入该重复系列的排除列表（EXDATE），不会影响系列中的其他日期。
            </div>
          ) : (
            <>
              <label className="cal-field">
                <span className="cal-label">标题</span>
                <input
                  type="text"
                  className="cal-input"
                  placeholder="例如：产品周会"
                  value={form.title}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      title: e.target.value,
                      validationError: null,
                    })
                  }
                  onKeyDown={handleTitleKeyDown}
                />
              </label>

              <div className="cal-form-row cal-form-row--3">
                <label className="cal-field">
                  <span className="cal-label">所属日历</span>
                  <Select
                    ariaLabel="所属日历"
                    value={form.calendarId}
                    onChange={(val) =>
                      setForm({
                        ...form,
                        calendarId: val,
                        validationError: null,
                      })
                    }
                    options={calendarOptions}
                  />
                </label>

                <label className="cal-field">
                  <span className="cal-label">状态</span>
                  <Select
                    ariaLabel="日程状态"
                    value={form.status}
                    onChange={(val) =>
                      setForm({
                        ...form,
                        status: val as CalendarEventStatus,
                      })
                    }
                    options={EVENT_STATUS_OPTIONS}
                  />
                </label>

                <label className="cal-field">
                  <span className="cal-label">忙闲状态</span>
                  <Select
                    ariaLabel="忙闲状态"
                    value={form.transparency}
                    onChange={(val) =>
                      setForm({
                        ...form,
                        transparency: val as CalendarEventTransparency,
                      })
                    }
                    options={EVENT_TRANSPARENCY_OPTIONS}
                  />
                </label>
              </div>

              <div className="cal-field-inline">
                <span className="cal-label">全天事件</span>
                <BaseSwitch
                  checked={form.allDay}
                  onCheckedChange={(checked) => {
                    const nextInputs = toggleAllDayInputs(
                      checked,
                      form.startsAtLocal,
                      form.endsAtLocal,
                    );
                    setForm({
                      ...form,
                      allDay: checked,
                      startsAtLocal: nextInputs.startsAtLocal,
                      endsAtLocal: nextInputs.endsAtLocal,
                      validationError: null,
                    });
                  }}
                  ariaLabel="全天事件"
                />
              </div>

              <div className="cal-form-row">
                <label className="cal-field">
                  <span className="cal-label">
                    {form.allDay ? '开始日期' : '开始时间'}
                  </span>
                  <input
                    type={form.allDay ? 'date' : 'datetime-local'}
                    className="cal-input tabular-nums"
                    value={form.startsAtLocal}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        startsAtLocal: e.target.value,
                        validationError: null,
                      })
                    }
                  />
                </label>

                <label className="cal-field">
                  <span className="cal-label">
                    {form.allDay ? '结束日期' : '结束时间'}
                  </span>
                  <input
                    type={form.allDay ? 'date' : 'datetime-local'}
                    className="cal-input tabular-nums"
                    value={form.endsAtLocal}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        endsAtLocal: e.target.value,
                        validationError: null,
                      })
                    }
                  />
                </label>
              </div>

              <label className="cal-field">
                <span className="cal-label">重复规则</span>
                <Select
                  ariaLabel="重复规则"
                  value={form.rrulePreset}
                  onChange={(val) => setForm({ ...form, rrulePreset: val })}
                  options={RRULE_PRESET_OPTIONS}
                />
              </label>

              {form.rrulePreset === '__custom__' ? (
                <label className="cal-field">
                  <span className="cal-label">自定义 RRULE</span>
                  <input
                    type="text"
                    className="cal-input"
                    placeholder="例如：FREQ=WEEKLY;BYDAY=MO,WE,FR"
                    value={form.customRrule}
                    onChange={(e) =>
                      setForm({ ...form, customRrule: e.target.value })
                    }
                  />
                </label>
              ) : null}

              <label className="cal-field">
                <span className="cal-label">地点</span>
                <input
                  type="text"
                  className="cal-input"
                  placeholder="会议室或线上链接"
                  value={form.location}
                  onChange={(e) =>
                    setForm({ ...form, location: e.target.value })
                  }
                />
              </label>

              <div className="cal-field">
                <span className="cal-label">参与者</span>
                {form.attendees.length > 0 ? (
                  <div className="cal-chip-list">
                    {form.attendees.map((person) => (
                      <span key={person} className="cal-chip">
                        <span className="cal-chip-text">{person}</span>
                        <button
                          type="button"
                          className="cal-chip-remove"
                          aria-label={`移除参与者 ${person}`}
                          onClick={() =>
                            setForm({
                              ...form,
                              attendees: form.attendees.filter(
                                (p) => p !== person,
                              ),
                            })
                          }
                        >
                          <X size={11} strokeWidth={2} />
                        </button>
                      </span>
                    ))}
                  </div>
                ) : null}
                <div className="cal-inline-add-row">
                  <input
                    type="text"
                    className="cal-input"
                    placeholder="输入姓名或邮箱，回车或逗号添加"
                    value={form.attendeeInput}
                    onChange={(e) =>
                      setForm({ ...form, attendeeInput: e.target.value })
                    }
                    onKeyDown={handleAttendeeKeyDown}
                    onBlur={commitAttendeeInput}
                  />
                  <button
                    type="button"
                    className="cal-btn-secondary"
                    onClick={commitAttendeeInput}
                    disabled={!form.attendeeInput.trim()}
                  >
                    <Plus size={13} strokeWidth={2} />
                    <span>添加</span>
                  </button>
                </div>
              </div>

              <div className="cal-field">
                <span className="cal-label">关联资源（fdb:// 或 https://）</span>
                {form.linkedUris.length > 0 ? (
                  <div className="cal-uri-list">
                    {form.linkedUris.map((uri) => (
                      <div key={uri} className="cal-uri-row">
                        <button
                          type="button"
                          className="cal-uri-jump"
                          onClick={() => handleOpenLinkedUri(uri)}
                          title={`打开 ${uri}`}
                        >
                          {uri.startsWith('fdb://') ? (
                            <Link2 size={12} strokeWidth={1.75} />
                          ) : (
                            <ExternalLink size={12} strokeWidth={1.75} />
                          )}
                          <span className="cal-uri-text">{uri}</span>
                        </button>
                        <button
                          type="button"
                          className="cal-chip-remove"
                          aria-label={`移除链接 ${uri}`}
                          onClick={() =>
                            setForm({
                              ...form,
                              linkedUris: form.linkedUris.filter(
                                (u) => u !== uri,
                              ),
                            })
                          }
                        >
                          <X size={12} strokeWidth={2} />
                        </button>
                      </div>
                    ))}
                  </div>
                ) : null}
                <div className="cal-inline-add-row">
                  <input
                    type="text"
                    className="cal-input"
                    placeholder="例如：fdb://default/kb/doc-1 或 https://..."
                    value={form.uriInput}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        uriInput: e.target.value,
                        validationError: null,
                      })
                    }
                    onKeyDown={handleUriKeyDown}
                  />
                  <button
                    type="button"
                    className="cal-btn-secondary"
                    onClick={commitUriInput}
                    disabled={!form.uriInput.trim()}
                  >
                    <Plus size={13} strokeWidth={2} />
                    <span>添加</span>
                  </button>
                </div>
              </div>

              <label className="cal-field">
                <span className="cal-label">备注说明</span>
                <textarea
                  className="cal-textarea"
                  placeholder="补充议程或关联上下文"
                  value={form.description}
                  onChange={(e) =>
                    setForm({ ...form, description: e.target.value })
                  }
                />
              </label>
            </>
          )}
        </div>
      ) : null}
    </ModalDialog>
  );
}

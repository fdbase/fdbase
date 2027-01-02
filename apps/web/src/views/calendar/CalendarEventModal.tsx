import { useEffect, useState } from 'react';
import { Mic, PanelRight, Trash2 } from 'lucide-react';
import {
  findLinkedMeetingUri,
  startCalendarEventMeeting,
} from '../../api/calendar';
import { humanizeApiError } from '../../api/client';
import type {
  CalendarEventId,
  CalendarEventSummary,
  CalendarId,
  CreateCalendarEventRequest,
  UpdateCalendarEventRequest,
} from '../../api/types';
import { ModalDialog, type SelectOption } from '../../primitives';
import { useSidePaneOptional } from '../../shell/sidepane';
import {
  CalendarEventFormFields,
  type EventFormState,
} from './CalendarEventFormFields';
import {
  buildEventTimestamps,
  classifyRrule,
  eventToFormInputs,
  isSupportedLinkedUri,
  parseCommaSeparatedList,
  resolveRruleValue,
  toLocalDateTimeInput,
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
  readOnly?: boolean;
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
  onRefresh?: () => Promise<void> | void;
}

function buildInitialForm(draft: EventModalDraft): EventFormState {
  const ev = draft.sourceEvent;
  if (ev) {
    const inputs = eventToFormInputs(ev.starts_at, ev.ends_at, ev.all_day);
    const { preset, custom } = classifyRrule(ev.rrule);
    return {
      calendarId: ev.calendar_id, title: ev.title, startsAtLocal: inputs.startsAtLocal,
      endsAtLocal: inputs.endsAtLocal, allDay: ev.all_day, rrulePreset: preset, customRrule: custom,
      location: ev.location ?? '', description: ev.description ?? '', status: ev.status,
      transparency: ev.transparency ?? 'opaque', attendees: ev.attendees ?? [], attendeeInput: '',
      linkedUris: ev.linked_uris ?? [], uriInput: '', scope: 'series', deleteConfirm: false, validationError: null,
    };
  }
  const base = draft.initialDay
    ? new Date(draft.initialDay.getFullYear(), draft.initialDay.getMonth(), draft.initialDay.getDate(), draft.initialHour ?? 9, 0, 0)
    : new Date();
  if (!draft.initialDay) { base.setMinutes(0, 0, 0); base.setHours(base.getHours() + 1); }
  const end = new Date(base.getTime() + 60 * 60 * 1000);
  return {
    calendarId: draft.calendarId, title: '', startsAtLocal: toLocalDateTimeInput(base),
    endsAtLocal: toLocalDateTimeInput(end), allDay: false, rrulePreset: '', customRrule: '',
    location: '', description: '', status: 'confirmed', transparency: 'opaque',
    attendees: [], attendeeInput: '', linkedUris: [], uriInput: '', scope: 'series', deleteConfirm: false, validationError: null,
  };
}

export function CalendarEventModal({
  draft,
  calendarOptions,
  readOnly = false,
  busy,
  saving,
  onClose,
  onCreate,
  onUpdate,
  onExcludeOccurrence,
  onDelete,
  onNavigateFdbUri,
  onRefresh,
}: CalendarEventModalProps) {
  const sidePane = useSidePaneOptional();
  const [form, setForm] = useState<EventFormState | null>(() =>
    draft ? buildInitialForm(draft) : null,
  );
  const [startingMeeting, setStartingMeeting] = useState(false);

  useEffect(() => {
    setForm(draft ? buildInitialForm(draft) : null);
    setStartingMeeting(false);
  }, [draft]);

  const isRecurringOccurrence = Boolean(
    draft?.editingId &&
      draft.occurrenceStartsAt &&
      draft.sourceEvent?.rrule?.trim(),
  );

  const patchForm = (patch: Partial<EventFormState>) => {
    setForm((prev) => (prev ? { ...prev, ...patch } : prev));
  };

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
    if (readOnly || !draft || !form) return;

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
    if (readOnly || !draft?.editingId) return;
    try { await onDelete(draft.editingId); onClose(); } catch (err) {
      patchForm({ validationError: err instanceof Error ? err.message : '删除日程失败' });
    }
  };

  const linkedMeetingUri = findLinkedMeetingUri(form?.linkedUris);

  const handleMeetingAction = async () => {
    if (!draft?.editingId) return;
    if (linkedMeetingUri) { onNavigateFdbUri?.(linkedMeetingUri); onClose(); return; }
    setStartingMeeting(true);
    try {
      const res = await startCalendarEventMeeting(draft.editingId, { space_id: draft.sourceEvent?.space_id });
      if (res.event?.linked_uris) patchForm({ linkedUris: res.event.linked_uris });
      await onRefresh?.();
      onNavigateFdbUri?.(res.meeting_uri);
      onClose();
    } catch (err) { patchForm({ validationError: humanizeApiError(err) }); } finally { setStartingMeeting(false); }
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
                form.deleteConfirm && !readOnly ? (
                  <button
                    type="button"
                    className="cal-btn-danger"
                    disabled={busy || readOnly}
                    onClick={() => void handleConfirmDelete()}
                  >
                    <Trash2 size={14} strokeWidth={1.75} />
                    <span>确认删除</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="cal-btn-secondary"
                    disabled={busy || readOnly}
                    onClick={() => patchForm({ deleteConfirm: true })}
                  >
                    <Trash2 size={14} strokeWidth={1.75} />
                    <span>删除日程</span>
                  </button>
                )
              ) : null}
            </div>
            <div className="cal-dialog-footer-actions">
              {draft.editingId ? (
                <button type="button" className="cal-btn-secondary" data-testid="cal-event-start-meeting-btn" disabled={startingMeeting} onClick={() => void handleMeetingAction()}>
                  <Mic size={13} strokeWidth={1.75} />
                  <span>{startingMeeting ? '创建中…' : linkedMeetingUri ? '打开会议纪要' : '发起会议纪要'}</span>
                </button>
              ) : null}
              {draft.editingId && draft.sourceEvent && sidePane ? (
                <button type="button" className="cal-btn-secondary" onClick={() => { sidePane.openSidePaneTab({ kind: 'calendar_event', title: draft.sourceEvent!.title, uri: `fdb://${draft.sourceEvent!.space_id}/calendar/${draft.editingId}`, payload: { eventId: draft.editingId! } }); onClose(); }}>
                  <PanelRight size={13} strokeWidth={1.75} /><span>在副屏打开</span>
                </button>
              ) : null}
              <button type="button" className="cal-btn-secondary" onClick={onClose}>取消</button>
              <button
                type="button"
                className={isExcludingOnly ? 'cal-btn-danger' : 'cal-btn-primary'}
                disabled={busy || readOnly || (!isExcludingOnly && (!form.title.trim() || !form.calendarId))}
                onClick={() => void handleSubmit()}
              >
                {saving ? '保存中…' : isExcludingOnly ? '取消此日实例' : '保存日程'}
              </button>
            </div>
          </div>
        ) : null
      }
    >
      {draft && form ? (
        <CalendarEventFormFields
          form={form}
          calendarOptions={calendarOptions}
          readOnly={readOnly}
          isRecurringOccurrence={isRecurringOccurrence}
          occurrenceStartsAt={draft.occurrenceStartsAt}
          onPatchForm={patchForm}
          onSubmit={() => void handleSubmit()}
          onCommitAttendee={commitAttendeeInput}
          onCommitUri={commitUriInput}
          onOpenLinkedUri={handleOpenLinkedUri}
        />
      ) : null}
    </ModalDialog>
  );
}

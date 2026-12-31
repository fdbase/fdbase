import { useMemo, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import {
  AlertTriangle,
  CalendarPlus,
  ChevronLeft,
  ChevronRight,
  Download,
  Plus,
  Repeat,
  Settings2,
  Trash2,
  Upload,
} from 'lucide-react';
import type {
  CalendarEventId,
  CalendarEventOccurrence,
  CalendarEventStatus,
  CalendarId,
  ImportIcsResponse,
} from '../api/types';
import { useCalendar } from '../hooks/useCalendar';
import {
  ActionTooltip,
  BaseSwitch,
  ModalDialog,
  PageFrame,
  Select,
} from '../primitives';
import { useAppState } from '../state/app-store';
import './calendar.css';

const WEEKDAY_LABELS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

const RRULE_PRESET_OPTIONS = [
  { value: '', label: '不重复' },
  { value: 'FREQ=DAILY', label: '每天' },
  { value: 'FREQ=WEEKLY', label: '每周' },
  { value: 'FREQ=MONTHLY', label: '每月' },
  { value: '__custom__', label: '自定义 RRULE' },
];

const EVENT_STATUS_OPTIONS = [
  { value: 'confirmed', label: '已确认' },
  { value: 'tentative', label: '待定' },
  { value: 'cancelled', label: '已取消' },
];

type CalendarModalState =
  | { kind: 'none' }
  | {
      kind: 'event';
      editingId: CalendarEventId | null;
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
      confirmDelete: boolean;
    }
  | {
      kind: 'manage_calendars';
      newName: string;
      newDescription: string;
      newTimezone: string;
      confirmDeleteId: CalendarId | null;
    }
  | {
      kind: 'import_ics';
      calendarId: CalendarId;
      icsContent: string;
      result: ImportIcsResponse | null;
    };

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function toDateKey(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function toLocalDateTimeInput(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatTimeShort(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatRangeHeading(anchorDate: Date, viewMode: 'month' | 'week'): string {
  if (viewMode === 'month') {
    return `${anchorDate.getFullYear()}年${anchorDate.getMonth() + 1}月`;
  }
  const day = anchorDate.getDay();
  const diff = day === 0 ? -6 : 1 - day;
  const start = new Date(
    anchorDate.getFullYear(),
    anchorDate.getMonth(),
    anchorDate.getDate() + diff,
  );
  const end = new Date(start);
  end.setDate(end.getDate() + 6);
  return `${start.getFullYear()}/${pad2(start.getMonth() + 1)}/${pad2(start.getDate())} – ${pad2(end.getMonth() + 1)}/${pad2(end.getDate())}`;
}

function classifyRrule(rrule: string | null | undefined): {
  preset: string;
  custom: string;
} {
  const trimmed = rrule?.trim() ?? '';
  if (!trimmed) return { preset: '', custom: '' };
  if (
    trimmed === 'FREQ=DAILY' ||
    trimmed === 'FREQ=WEEKLY' ||
    trimmed === 'FREQ=MONTHLY'
  ) {
    return { preset: trimmed, custom: '' };
  }
  return { preset: '__custom__', custom: trimmed };
}

function isImeComposing(event: KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}

export function CalendarView() {
  const { spaces, activeSpaceId, setActiveSpaceId } = useAppState();
  const {
    viewMode,
    setViewMode,
    anchorDate,
    range,
    calendars,
    selectedCalendarId,
    setSelectedCalendarId,
    defaultCalendarId,
    eventsById,
    occurrences,
    conflicts,
    conflictingEventIds,
    phase,
    error,
    clearError,
    goToday,
    goPrev,
    goNext,
    createCalendar,
    deleteCalendar,
    createEvent,
    updateEvent,
    deleteEvent,
    importIcs,
    exportIcs,
  } = useCalendar(activeSpaceId);

  const [modal, setModal] = useState<CalendarModalState>({ kind: 'none' });
  const icsFileInputRef = useRef<HTMLInputElement | null>(null);

  const todayKey = useMemo(() => toDateKey(new Date()), []);

  const gridDays = useMemo(() => {
    const count = viewMode === 'week' ? 7 : 42;
    const days: Date[] = [];
    for (let i = 0; i < count; i += 1) {
      const d = new Date(range.start);
      d.setDate(d.getDate() + i);
      days.push(d);
    }
    return days;
  }, [range.start, viewMode]);

  const occurrencesByDay = useMemo(() => {
    const map = new Map<string, CalendarEventOccurrence[]>();
    for (const occ of occurrences) {
      const d = new Date(occ.starts_at);
      if (Number.isNaN(d.getTime())) continue;
      const key = toDateKey(d);
      const list = map.get(key);
      if (list) {
        list.push(occ);
      } else {
        map.set(key, [occ]);
      }
    }
    for (const list of map.values()) {
      list.sort((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at));
    }
    return map;
  }, [occurrences]);

  const spaceOptions = useMemo(
    () => spaces.map((s) => ({ value: s.id, label: s.name })),
    [spaces],
  );

  const calendarOptions = useMemo(
    () => calendars.map((c) => ({ value: c.id, label: c.name })),
    [calendars],
  );

  const openCreateEvent = (day?: Date) => {
    const targetCalendarId = defaultCalendarId ?? '';
    const base = day
      ? new Date(day.getFullYear(), day.getMonth(), day.getDate(), 9, 0, 0)
      : new Date();
    if (!day) {
      base.setMinutes(0, 0, 0);
      base.setHours(base.getHours() + 1);
    }
    const end = new Date(base.getTime() + 60 * 60 * 1000);
    setModal({
      kind: 'event',
      editingId: null,
      calendarId: targetCalendarId,
      title: '',
      startsAtLocal: toLocalDateTimeInput(base),
      endsAtLocal: toLocalDateTimeInput(end),
      allDay: false,
      rrulePreset: '',
      customRrule: '',
      location: '',
      description: '',
      status: 'confirmed',
      confirmDelete: false,
    });
  };

  const openEditOccurrence = (occ: CalendarEventOccurrence) => {
    const full = eventsById.get(occ.event_id);
    const startDate = new Date(full?.starts_at ?? occ.starts_at);
    const endDate = new Date(full?.ends_at ?? occ.ends_at);
    const { preset, custom } = classifyRrule(full?.rrule ?? occ.rrule);
    setModal({
      kind: 'event',
      editingId: occ.event_id,
      calendarId: full?.calendar_id ?? occ.calendar_id,
      title: full?.title ?? occ.title,
      startsAtLocal: toLocalDateTimeInput(startDate),
      endsAtLocal: toLocalDateTimeInput(endDate),
      allDay: full?.all_day ?? occ.all_day,
      rrulePreset: preset,
      customRrule: custom,
      location: full?.location ?? occ.location,
      description: full?.description ?? '',
      status: full?.status ?? occ.status,
      confirmDelete: false,
    });
  };

  const handleSaveEvent = async () => {
    if (modal.kind !== 'event') return;
    const title = modal.title.trim();
    if (!title || !modal.calendarId) return;

    const startsIso = new Date(modal.startsAtLocal).toISOString();
    const endsIso = new Date(modal.endsAtLocal).toISOString();
    const resolvedRrule =
      modal.rrulePreset === '__custom__'
        ? modal.customRrule.trim() || null
        : modal.rrulePreset || null;

    if (modal.editingId) {
      await updateEvent(modal.editingId, {
        title,
        starts_at: startsIso,
        ends_at: endsIso,
        all_day: modal.allDay,
        rrule: resolvedRrule,
        location: modal.location.trim(),
        description: modal.description.trim(),
        status: modal.status,
      });
    } else {
      await createEvent({
        calendar_id: modal.calendarId,
        title,
        starts_at: startsIso,
        ends_at: endsIso,
        all_day: modal.allDay,
        rrule: resolvedRrule,
        location: modal.location.trim() || null,
        description: modal.description.trim() || null,
        status: modal.status,
      });
    }
    setModal({ kind: 'none' });
  };

  const handleConfirmDeleteEvent = async () => {
    if (modal.kind !== 'event' || !modal.editingId) return;
    await deleteEvent(modal.editingId);
    setModal({ kind: 'none' });
  };

  const handleCreateCalendarSubmit = async () => {
    if (modal.kind !== 'manage_calendars' || !activeSpaceId) return;
    const name = modal.newName.trim();
    if (!name) return;
    await createCalendar({
      space_id: activeSpaceId,
      name,
      description: modal.newDescription.trim() || null,
      timezone: modal.newTimezone.trim() || null,
    });
    setModal({
      ...modal,
      newName: '',
      newDescription: '',
    });
  };

  const handleIcsFilePicked = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || modal.kind !== 'import_ics') return;
    const text = await file.text();
    setModal({ ...modal, icsContent: text, result: null });
  };

  const handleImportSubmit = async () => {
    if (modal.kind !== 'import_ics') return;
    if (!modal.calendarId || !modal.icsContent.trim()) return;
    const result = await importIcs(modal.calendarId, modal.icsContent);
    setModal({ ...modal, result });
  };

  const handleExportCurrent = async () => {
    const targetId = defaultCalendarId;
    if (!targetId) return;
    const cal = calendars.find((c) => c.id === targetId);
    await exportIcs(targetId, cal?.name ?? 'calendar');
  };

  const handleEnterSubmit = (
    event: KeyboardEvent<HTMLInputElement>,
    submit: () => void,
  ) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      submit();
    }
  };

  const busy = phase !== 'idle';

  return (
    <PageFrame
      className="cal-page"
      title={
        <div className="cal-toolbar-left">
          {spaceOptions.length > 0 && activeSpaceId ? (
            <Select
              ariaLabel="选择空间"
              className="cal-space-select"
              value={activeSpaceId}
              onChange={(val) => setActiveSpaceId(val)}
              options={spaceOptions}
            />
          ) : null}

          <div className="cal-nav-group">
            <ActionTooltip label="上一个周期">
              <button
                type="button"
                className="cal-icon-btn"
                aria-label="上一个周期"
                onClick={goPrev}
              >
                <ChevronLeft size={16} strokeWidth={1.75} />
              </button>
            </ActionTooltip>
            <button type="button" className="cal-today-btn" onClick={goToday}>
              今天
            </button>
            <ActionTooltip label="下一个周期">
              <button
                type="button"
                className="cal-icon-btn"
                aria-label="下一个周期"
                onClick={goNext}
              >
                <ChevronRight size={16} strokeWidth={1.75} />
              </button>
            </ActionTooltip>
          </div>

          <span className="cal-range-label tabular-nums">
            {formatRangeHeading(anchorDate, viewMode)}
          </span>

          {conflicts.length > 0 ? (
            <span className="cal-conflict-badge tabular-nums">
              <AlertTriangle size={13} strokeWidth={1.75} />
              <span>{conflicts.length} 处冲突</span>
            </span>
          ) : null}
        </div>
      }
      actions={
        <div className="cal-toolbar-right">
          <div className="cal-segmented" role="tablist" aria-label="日历视图">
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'week'}
              className={`cal-segmented-btn${viewMode === 'week' ? ' is-active' : ''}`}
              onClick={() => setViewMode('week')}
            >
              周视图
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'month'}
              className={`cal-segmented-btn${viewMode === 'month' ? ' is-active' : ''}`}
              onClick={() => setViewMode('month')}
            >
              月视图
            </button>
          </div>

          <ActionTooltip label="导入 ICS">
            <button
              type="button"
              className="cal-icon-btn"
              aria-label="导入 ICS"
              disabled={!defaultCalendarId}
              onClick={() =>
                setModal({
                  kind: 'import_ics',
                  calendarId: defaultCalendarId ?? '',
                  icsContent: '',
                  result: null,
                })
              }
            >
              <Upload size={15} strokeWidth={1.75} />
            </button>
          </ActionTooltip>

          <ActionTooltip label="导出 ICS">
            <button
              type="button"
              className="cal-icon-btn"
              aria-label="导出 ICS"
              disabled={!defaultCalendarId || phase === 'exporting'}
              onClick={() => void handleExportCurrent()}
            >
              <Download size={15} strokeWidth={1.75} />
            </button>
          </ActionTooltip>

          <ActionTooltip label="管理日历">
            <button
              type="button"
              className="cal-icon-btn"
              aria-label="管理日历"
              onClick={() =>
                setModal({
                  kind: 'manage_calendars',
                  newName: '',
                  newDescription: '',
                  newTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                  confirmDeleteId: null,
                })
              }
            >
              <Settings2 size={15} strokeWidth={1.75} />
            </button>
          </ActionTooltip>

          <button
            type="button"
            className="cal-btn-primary"
            disabled={!defaultCalendarId}
            onClick={() => openCreateEvent()}
          >
            <Plus size={15} strokeWidth={2} />
            <span>新建日程</span>
          </button>
        </div>
      }
    >
      <div className="cal-content">
        {error ? (
          <div className="cal-banner-error" role="alert">
            <span>{error}</span>
            <button
              type="button"
              className="cal-btn-secondary"
              onClick={clearError}
            >
              关闭
            </button>
          </div>
        ) : null}

        <div className="cal-filter-bar" aria-label="日历筛选">
          <button
            type="button"
            className={`cal-filter-pill${selectedCalendarId === null ? ' is-active' : ''}`}
            onClick={() => setSelectedCalendarId(null)}
          >
            <span>全部日历</span>
          </button>
          {calendars.map((cal) => (
            <button
              key={cal.id}
              type="button"
              className={`cal-filter-pill${selectedCalendarId === cal.id ? ' is-active' : ''}`}
              onClick={() =>
                setSelectedCalendarId(
                  selectedCalendarId === cal.id ? null : cal.id,
                )
              }
            >
              <span className="cal-filter-dot" aria-hidden="true" />
              <span>{cal.name}</span>
            </button>
          ))}
          <ActionTooltip label="新建日历">
            <button
              type="button"
              className="cal-icon-btn"
              aria-label="新建日历"
              onClick={() =>
                setModal({
                  kind: 'manage_calendars',
                  newName: '',
                  newDescription: '',
                  newTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                  confirmDeleteId: null,
                })
              }
            >
              <CalendarPlus size={14} strokeWidth={1.75} />
            </button>
          </ActionTooltip>
        </div>

        {!activeSpaceId ? (
          <div className="cal-empty-state">请先选择一个工作空间以查看日程。</div>
        ) : viewMode === 'month' ? (
          <div className="cal-month-wrap">
            <div className="cal-weekday-row">
              {WEEKDAY_LABELS.map((label) => (
                <div key={label} className="cal-weekday-cell">
                  {label}
                </div>
              ))}
            </div>
            <div className="cal-month-grid">
              {gridDays.map((day) => {
                const key = toDateKey(day);
                const isToday = key === todayKey;
                const isOutside = day.getMonth() !== anchorDate.getMonth();
                const dayEvents = occurrencesByDay.get(key) ?? [];
                const visibleEvents = dayEvents.slice(0, 3);
                const overflowCount = dayEvents.length - visibleEvents.length;

                return (
                  <div
                    key={key}
                    className={`cal-day-cell${isToday ? ' is-today' : ''}${isOutside ? ' is-outside' : ''}`}
                    onClick={() => openCreateEvent(day)}
                  >
                    <div className="cal-day-header">
                      <span className="cal-day-num tabular-nums">
                        {day.getDate()}
                      </span>
                    </div>
                    <div className="cal-day-events">
                      {visibleEvents.map((occ) => {
                        const isConflict = conflictingEventIds.has(occ.event_id);
                        return (
                          <button
                            key={`${occ.event_id}-${occ.starts_at}`}
                            type="button"
                            className={`cal-event-pill${isConflict ? ' is-conflict' : ''}${occ.status === 'cancelled' ? ' is-cancelled' : ''}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              openEditOccurrence(occ);
                            }}
                          >
                            {!occ.all_day ? (
                              <span className="cal-event-pill-time tabular-nums">
                                {formatTimeShort(occ.starts_at)}
                              </span>
                            ) : null}
                            <span className="cal-event-pill-title">
                              {occ.title}
                            </span>
                            {occ.is_recurring ? (
                              <Repeat size={11} strokeWidth={1.75} />
                            ) : null}
                          </button>
                        );
                      })}
                      {overflowCount > 0 ? (
                        <span className="cal-day-more tabular-nums">
                          +{overflowCount} 项
                        </span>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="cal-week-grid">
            {gridDays.map((day, idx) => {
              const key = toDateKey(day);
              const isToday = key === todayKey;
              const dayEvents = occurrencesByDay.get(key) ?? [];

              return (
                <div
                  key={key}
                  className={`cal-week-col${isToday ? ' is-today' : ''}`}
                >
                  <div className="cal-week-col-header">
                    <span className="cal-week-col-day">
                      {WEEKDAY_LABELS[idx]}
                    </span>
                    <button
                      type="button"
                      className="cal-day-num tabular-nums"
                      aria-label={`在 ${key} 新建日程`}
                      onClick={() => openCreateEvent(day)}
                    >
                      {day.getDate()}
                    </button>
                  </div>

                  <div className="cal-week-col-list">
                    {dayEvents.length === 0 ? (
                      <div className="cal-week-empty">暂无日程</div>
                    ) : (
                      dayEvents.map((occ) => {
                        const isConflict = conflictingEventIds.has(occ.event_id);
                        return (
                          <button
                            key={`${occ.event_id}-${occ.starts_at}`}
                            type="button"
                            className={`cal-week-card${isConflict ? ' is-conflict' : ''}`}
                            onClick={() => openEditOccurrence(occ)}
                          >
                            <div className="cal-week-card-top">
                              <span className="cal-week-card-time tabular-nums">
                                {occ.all_day
                                  ? '全天'
                                  : `${formatTimeShort(occ.starts_at)} – ${formatTimeShort(occ.ends_at)}`}
                              </span>
                              {occ.is_recurring ? (
                                <Repeat size={12} strokeWidth={1.75} />
                              ) : null}
                            </div>
                            <span className="cal-week-card-title">
                              {occ.title}
                            </span>
                            <div className="cal-week-card-meta">
                              {occ.location ? <span>{occ.location}</span> : null}
                              {isConflict ? (
                                <span className="cal-week-conflict-tag">
                                  时间冲突
                                </span>
                              ) : null}
                            </div>
                          </button>
                        );
                      })
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Create / Edit Event Dialog */}
      <ModalDialog
        open={modal.kind === 'event'}
        onOpenChange={(open) => {
          if (!open) setModal({ kind: 'none' });
        }}
        title={
          modal.kind === 'event' && modal.editingId ? '编辑日程' : '新建日程'
        }
        footer={
          modal.kind === 'event' ? (
            <div className="cal-dialog-footer-split">
              <div>
                {modal.editingId ? (
                  modal.confirmDelete ? (
                    <button
                      type="button"
                      className="cal-btn-danger"
                      disabled={busy}
                      onClick={() => void handleConfirmDeleteEvent()}
                    >
                      <Trash2 size={14} strokeWidth={1.75} />
                      <span>确认删除</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="cal-btn-secondary"
                      disabled={busy}
                      onClick={() =>
                        setModal({ ...modal, confirmDelete: true })
                      }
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
                  onClick={() => setModal({ kind: 'none' })}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="cal-btn-primary"
                  disabled={busy || !modal.title.trim() || !modal.calendarId}
                  onClick={() => void handleSaveEvent()}
                >
                  {phase === 'saving' ? '保存中…' : '保存日程'}
                </button>
              </div>
            </div>
          ) : null
        }
      >
        {modal.kind === 'event' ? (
          <div className="cal-form">
            <label className="cal-field">
              <span className="cal-label">标题</span>
              <input
                type="text"
                className="cal-input"
                placeholder="例如：产品周会"
                value={modal.title}
                onChange={(e) => setModal({ ...modal, title: e.target.value })}
                onKeyDown={(e) =>
                  handleEnterSubmit(e, () => void handleSaveEvent())
                }
              />
            </label>

            <div className="cal-form-row">
              <label className="cal-field">
                <span className="cal-label">所属日历</span>
                <Select
                  ariaLabel="所属日历"
                  value={modal.calendarId}
                  onChange={(val) => setModal({ ...modal, calendarId: val })}
                  options={calendarOptions}
                  disabled={Boolean(modal.editingId)}
                />
              </label>

              <label className="cal-field">
                <span className="cal-label">状态</span>
                <Select
                  ariaLabel="日程状态"
                  value={modal.status}
                  onChange={(val) =>
                    setModal({
                      ...modal,
                      status: val as CalendarEventStatus,
                    })
                  }
                  options={EVENT_STATUS_OPTIONS}
                />
              </label>
            </div>

            <div className="cal-field-inline">
              <span className="cal-label">全天事件</span>
              <BaseSwitch
                checked={modal.allDay}
                onCheckedChange={(checked) =>
                  setModal({ ...modal, allDay: checked })
                }
                ariaLabel="全天事件"
              />
            </div>

            <div className="cal-form-row">
              <label className="cal-field">
                <span className="cal-label">开始时间</span>
                <input
                  type="datetime-local"
                  className="cal-input tabular-nums"
                  value={modal.startsAtLocal}
                  onChange={(e) =>
                    setModal({ ...modal, startsAtLocal: e.target.value })
                  }
                />
              </label>

              <label className="cal-field">
                <span className="cal-label">结束时间</span>
                <input
                  type="datetime-local"
                  className="cal-input tabular-nums"
                  value={modal.endsAtLocal}
                  onChange={(e) =>
                    setModal({ ...modal, endsAtLocal: e.target.value })
                  }
                />
              </label>
            </div>

            <label className="cal-field">
              <span className="cal-label">重复规则</span>
              <Select
                ariaLabel="重复规则"
                value={modal.rrulePreset}
                onChange={(val) => setModal({ ...modal, rrulePreset: val })}
                options={RRULE_PRESET_OPTIONS}
              />
            </label>

            {modal.rrulePreset === '__custom__' ? (
              <label className="cal-field">
                <span className="cal-label">自定义 RRULE</span>
                <input
                  type="text"
                  className="cal-input"
                  placeholder="例如：FREQ=WEEKLY;BYDAY=MO,WE,FR"
                  value={modal.customRrule}
                  onChange={(e) =>
                    setModal({ ...modal, customRrule: e.target.value })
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
                value={modal.location}
                onChange={(e) =>
                  setModal({ ...modal, location: e.target.value })
                }
              />
            </label>

            <label className="cal-field">
              <span className="cal-label">备注说明</span>
              <textarea
                className="cal-textarea"
                placeholder="补充议程或关联上下文"
                value={modal.description}
                onChange={(e) =>
                  setModal({ ...modal, description: e.target.value })
                }
              />
            </label>
          </div>
        ) : null}
      </ModalDialog>

      {/* Manage Calendars Dialog */}
      <ModalDialog
        open={modal.kind === 'manage_calendars'}
        onOpenChange={(open) => {
          if (!open) setModal({ kind: 'none' });
        }}
        title="管理日历"
        description="在当前工作空间中创建或移除子日历。"
      >
        {modal.kind === 'manage_calendars' ? (
          <div>
            <div className="cal-manage-list">
              {calendars.map((cal) => (
                <div key={cal.id} className="cal-manage-item">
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
                  {!cal.is_default ? (
                    modal.confirmDeleteId === cal.id ? (
                      <button
                        type="button"
                        className="cal-btn-danger"
                        disabled={busy}
                        onClick={() => void deleteCalendar(cal.id)}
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
                            setModal({ ...modal, confirmDeleteId: cal.id })
                          }
                        >
                          <Trash2 size={14} strokeWidth={1.75} />
                        </button>
                      </ActionTooltip>
                    )
                  ) : null}
                </div>
              ))}
            </div>

            <div className="cal-form">
              <label className="cal-field">
                <span className="cal-label">新日历名称</span>
                <input
                  type="text"
                  className="cal-input"
                  placeholder="例如：版本发布日历"
                  value={modal.newName}
                  onChange={(e) =>
                    setModal({ ...modal, newName: e.target.value })
                  }
                  onKeyDown={(e) =>
                    handleEnterSubmit(e, () => void handleCreateCalendarSubmit())
                  }
                />
              </label>

              <div className="cal-form-row">
                <label className="cal-field">
                  <span className="cal-label">时区</span>
                  <input
                    type="text"
                    className="cal-input"
                    value={modal.newTimezone}
                    onChange={(e) =>
                      setModal({ ...modal, newTimezone: e.target.value })
                    }
                  />
                </label>

                <label className="cal-field">
                  <span className="cal-label">描述（可选）</span>
                  <input
                    type="text"
                    className="cal-input"
                    placeholder="日历用途"
                    value={modal.newDescription}
                    onChange={(e) =>
                      setModal({ ...modal, newDescription: e.target.value })
                    }
                  />
                </label>
              </div>

              <button
                type="button"
                className="cal-btn-primary"
                disabled={busy || !modal.newName.trim()}
                onClick={() => void handleCreateCalendarSubmit()}
              >
                <Plus size={14} strokeWidth={2} />
                <span>创建日历</span>
              </button>
            </div>
          </div>
        ) : null}
      </ModalDialog>

      {/* Import ICS Dialog */}
      <ModalDialog
        open={modal.kind === 'import_ics'}
        onOpenChange={(open) => {
          if (!open) setModal({ kind: 'none' });
        }}
        title="导入 ICS 日历文件"
        description="上传 .ics 文件或直接粘贴 RFC 5545 日历文本。"
        footer={
          modal.kind === 'import_ics' ? (
            <div className="cal-dialog-footer-actions">
              <button
                type="button"
                className="cal-btn-secondary"
                onClick={() => setModal({ kind: 'none' })}
              >
                关闭
              </button>
              <button
                type="button"
                className="cal-btn-primary"
                disabled={
                  busy || !modal.calendarId || !modal.icsContent.trim()
                }
                onClick={() => void handleImportSubmit()}
              >
                {phase === 'importing' ? '导入中…' : '开始导入'}
              </button>
            </div>
          ) : null
        }
      >
        {modal.kind === 'import_ics' ? (
          <div className="cal-form">
            <label className="cal-field">
              <span className="cal-label">目标日历</span>
              <Select
                ariaLabel="目标日历"
                value={modal.calendarId}
                onChange={(val) => setModal({ ...modal, calendarId: val })}
                options={calendarOptions}
              />
            </label>

            <div>
              <input
                ref={icsFileInputRef}
                type="file"
                accept=".ics,text/calendar"
                className="cal-hidden-input"
                onChange={(e) => void handleIcsFilePicked(e)}
              />
              <button
                type="button"
                className="cal-btn-secondary"
                onClick={() => icsFileInputRef.current?.click()}
              >
                <Upload size={14} strokeWidth={1.75} />
                <span>选择 .ics 文件</span>
              </button>
            </div>

            <label className="cal-field">
              <span className="cal-label">ICS 文本内容</span>
              <textarea
                className="cal-textarea cal-textarea-mono"
                placeholder="BEGIN:VCALENDAR&#10;..."
                value={modal.icsContent}
                onChange={(e) =>
                  setModal({ ...modal, icsContent: e.target.value })
                }
              />
            </label>

            {modal.result ? (
              <div className="cal-import-result tabular-nums" role="status">
                导入完成：新增 {modal.result.imported_count} 条，更新{' '}
                {modal.result.updated_count} 条日程。
              </div>
            ) : null}
          </div>
        ) : null}
      </ModalDialog>
    </PageFrame>
  );
}

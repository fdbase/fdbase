import { useCallback, useEffect, useMemo, useState } from 'react';
import { CalendarDays, CalendarPlus } from 'lucide-react';
import type {
  CalendarEventId,
  CalendarEventOccurrence,
} from '../api/types';
import { useCalendar } from '../hooks/useCalendar';
import { PageFrame } from '../primitives';
import { useAppActions, useAppWorkspace } from '../state/app-store';
import { CalendarConflictDrawer } from './calendar/CalendarConflictDrawer';
import { CalendarDayAgenda } from './calendar/CalendarDayAgenda';
import {
  CalendarEventModal,
  type EventModalDraft,
} from './calendar/CalendarEventModal';
import { groupOccurrencesByDay, toDateKey } from './calendar/calendarHelpers';
import { CalendarIcsModal } from './calendar/CalendarIcsModal';
import { CalendarManageModal } from './calendar/CalendarManageModal';
import { CalendarMonthGrid } from './calendar/CalendarMonthGrid';
import { CalendarTimeCompass } from './calendar/CalendarTimeCompass';
import {
  CalendarToolbarLeft,
  CalendarToolbarRight,
} from './calendar/CalendarToolbar';
import { CalendarWeekTimeline } from './calendar/CalendarWeekTimeline';
import { CalendarYearView } from './calendar/CalendarYearView';
import './calendar.css';
import './calendar-horizon.css';

export interface CalendarViewProps {
  initialEventId?: CalendarEventId | null;
  onConsumeInitialEventId?: () => void;
  onNavigateFdbUri?: (uri: string) => void;
}

type OverlayModal =
  | { kind: 'none' }
  | { kind: 'event'; draft: EventModalDraft }
  | { kind: 'manage_calendars' }
  | { kind: 'import_ics' }
  | { kind: 'conflicts' };

export function CalendarView({
  initialEventId = null,
  onConsumeInitialEventId,
  onNavigateFdbUri,
}: CalendarViewProps) {
  const { spaces, activeSpaceId } = useAppWorkspace();
  const { setActiveSpaceId } = useAppActions();
  const cal = useCalendar(activeSpaceId);
  const {
    viewMode, setViewMode, anchorDate, setAnchorDate, range, calendars, calendarsById,
    defaultCalendarId, occurrences, conflicts, conflictingOccurrenceKeys, dailyDensityMap,
    hourlyDensityMap, monthEventCount, todayEventCount, truncated, phase, error, clearError,
    goToday, goPrev, goNext, resolveFullEvent, ensureDefaultCalendar, createCalendar,
    updateCalendar, deleteCalendar, createEvent, updateEvent, excludeOccurrence, deleteEvent,
    importIcs, exportIcs,
  } = cal;

  const [overlay, setOverlay] = useState<OverlayModal>({ kind: 'none' });
  const [compassOpen, setCompassOpen] = useState(true);
  const todayKey = useMemo(() => toDateKey(new Date()), []);

  const gridDays = useMemo(() => {
    const count = viewMode === 'week' ? 7 : viewMode === 'day' ? 1 : 42;
    const days: Date[] = [];
    for (let i = 0; i < count; i += 1) {
      const d = new Date(range.start);
      d.setDate(d.getDate() + i);
      days.push(d);
    }
    return days;
  }, [range.start, viewMode]);

  const occurrencesByDay = useMemo(
    () => groupOccurrencesByDay(occurrences, range),
    [occurrences, range],
  );

  const spaceOptions = useMemo(
    () => spaces.map((s) => ({ value: s.id, label: s.name })),
    [spaces],
  );

  const calendarOptions = useMemo(
    () => calendars.map((c) => ({ value: c.id, label: c.name })),
    [calendars],
  );
  const writableCalendarOptions = useMemo(
    () => calendars.filter((c) => !c.read_only).map((c) => ({ value: c.id, label: c.name })),
    [calendars],
  );
  const activeEventReadOnly =
    overlay.kind === 'event' &&
    Boolean(overlay.draft.editingId && calendarsById.get(overlay.draft.calendarId)?.read_only);

  const openCreateEvent = useCallback(
    (day?: Date, hour?: number) => {
      if (!defaultCalendarId) return;
      setOverlay({
        kind: 'event',
        draft: {
          editingId: null,
          sourceEvent: null,
          occurrenceStartsAt: null,
          calendarId: defaultCalendarId,
          initialDay: day,
          initialHour: hour,
        },
      });
    },
    [defaultCalendarId],
  );

  const openEditOccurrence = useCallback(
    async (occ: CalendarEventOccurrence) => {
      try {
        const full = await resolveFullEvent(occ.event_id);
        setOverlay({
          kind: 'event',
          draft: {
            editingId: full.id,
            sourceEvent: full,
            occurrenceStartsAt: occ.starts_at,
            calendarId: full.calendar_id,
          },
        });
      } catch {
        setOverlay({ kind: 'none' });
      }
    },
    [resolveFullEvent],
  );

  useEffect(() => {
    if (!initialEventId || !activeSpaceId) return;
    let cancelled = false;
    void resolveFullEvent(initialEventId)
      .then((full) => {
        if (cancelled) return;
        const startDate = new Date(full.starts_at);
        if (!Number.isNaN(startDate.getTime())) {
          setAnchorDate(startDate);
        }
        setOverlay({
          kind: 'event',
          draft: {
            editingId: full.id,
            sourceEvent: full,
            occurrenceStartsAt: full.starts_at,
            calendarId: full.calendar_id,
          },
        });
        onConsumeInitialEventId?.();
      })
      .catch(() => {
        if (!cancelled) onConsumeInitialEventId?.();
      });
    return () => {
      cancelled = true;
    };
  }, [
    activeSpaceId,
    initialEventId,
    onConsumeInitialEventId,
    resolveFullEvent,
    setAnchorDate,
  ]);

  const handleExportCurrent = async () => {
    if (!defaultCalendarId) return;
    const cal = calendarsById.get(defaultCalendarId);
    await exportIcs(defaultCalendarId, cal?.name ?? 'calendar');
  };

  const handleSelectMonth = useCallback(
    (year: number, monthIndex: number) => {
      setAnchorDate(new Date(year, monthIndex, 1, 0, 0, 0, 0));
      setViewMode('month');
    },
    [setAnchorDate, setViewMode],
  );

  const busy = phase !== 'idle';
  const showColdStartEmpty =
    Boolean(activeSpaceId) && phase === 'idle' && calendars.length === 0;

  return (
    <PageFrame
      className="cal-page"
      title={
        <CalendarToolbarLeft
          spaceOptions={spaceOptions}
          activeSpaceId={activeSpaceId}
          onChangeSpace={setActiveSpaceId}
          compassOpen={compassOpen}
          onToggleCompass={() => setCompassOpen((v) => !v)}
          anchorDate={anchorDate}
          viewMode={viewMode}
          conflictCount={conflicts.length}
          truncated={truncated}
          onPrev={goPrev}
          onToday={goToday}
          onNext={goNext}
          onOpenConflicts={() => setOverlay({ kind: 'conflicts' })}
        />
      }
      actions={
        <CalendarToolbarRight
          compassOpen={compassOpen}
          viewMode={viewMode}
          onChangeViewMode={setViewMode}
          hasDefaultCalendar={Boolean(defaultCalendarId)}
          exporting={phase === 'exporting'}
          onOpenImport={() => setOverlay({ kind: 'import_ics' })}
          onExport={() => void handleExportCurrent()}
          onOpenManage={() => setOverlay({ kind: 'manage_calendars' })}
          onCreateEvent={() => openCreateEvent()}
          showLunar={cal.showLunar}
          onToggleLunar={cal.toggleShowLunar}
        />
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

        {!activeSpaceId ? (
          <div className="cal-empty-state">请先选择工作空间</div>
        ) : showColdStartEmpty ? (
          <div className="cal-empty-state">
            <CalendarDays size={32} strokeWidth={1.5} />
            <p className="cal-empty-title">当前空间尚未初始化日历</p>
            <p className="cal-empty-desc">
              初始化默认日历后即可创建日程、检测时间冲突及导入导出 ICS。
            </p>
            <button
              type="button"
              className="cal-btn-primary"
              disabled={busy}
              onClick={() => void ensureDefaultCalendar()}
            >
              <CalendarPlus size={15} strokeWidth={2} />
              <span>初始化默认日历</span>
            </button>
          </div>
        ) : (
          <div className="cal-world-shell">
            {compassOpen ? (
              <CalendarTimeCompass
                anchorDate={anchorDate}
                todayKey={todayKey}
                viewMode={viewMode}
                calendars={calendars}
                dailyDensityMap={dailyDensityMap}
                hourlyDensityMap={hourlyDensityMap}
                monthEventCount={monthEventCount}
                todayEventCount={todayEventCount}
                onSelectDate={(day, nextMode) => {
                  setAnchorDate(day);
                  if (nextMode) setViewMode(nextMode);
                }}
                onSelectMonth={handleSelectMonth}
                onChangeViewMode={setViewMode}
                onToday={goToday}
                onToggleCalendarVisibility={(id) => void cal.toggleCalendarVisibility(id)}
                onShowAllCalendars={() => void cal.showAllCalendars()}
                onRetrySync={(id) => void cal.triggerSync(id)}
                syncingCalendarIds={cal.syncingCalendarIds}
              />
            ) : null}

            <div key={viewMode} className="cal-world-main">
              {viewMode === 'year' ? (
                <CalendarYearView
                  anchorDate={anchorDate}
                  todayKey={todayKey}
                  dailyDensityMap={dailyDensityMap}
                  onSelectMonth={handleSelectMonth}
                  onSelectDay={(day) => {
                    setAnchorDate(day);
                    setViewMode('day');
                  }}
                />
              ) : viewMode === 'month' ? (
                <CalendarMonthGrid
                  gridDays={gridDays}
                  anchorDate={anchorDate}
                  todayKey={todayKey}
                  occurrencesByDay={occurrencesByDay}
                  conflictingOccurrenceKeys={conflictingOccurrenceKeys}
                  calendarsById={calendarsById}
                  showLunar={cal.showLunar}
                  onCreateEvent={(day) => openCreateEvent(day)}
                  onSelectOccurrence={(occ) => void openEditOccurrence(occ)}
                />
              ) : viewMode === 'week' ? (
                <CalendarWeekTimeline
                  gridDays={gridDays}
                  todayKey={todayKey}
                  occurrencesByDay={occurrencesByDay}
                  conflictingOccurrenceKeys={conflictingOccurrenceKeys}
                  calendarsById={calendarsById}
                  onCreateEvent={openCreateEvent}
                  onSelectOccurrence={(occ) => void openEditOccurrence(occ)}
                />
              ) : (
                <CalendarDayAgenda
                  mode={viewMode}
                  anchorDate={anchorDate}
                  todayKey={todayKey}
                  occurrencesByDay={occurrencesByDay}
                  conflictingOccurrenceKeys={conflictingOccurrenceKeys}
                  calendarsById={calendarsById}
                  onCreateEvent={openCreateEvent}
                  onSelectOccurrence={(occ) => void openEditOccurrence(occ)}
                />
              )}
            </div>
          </div>
        )}
      </div>

      <CalendarEventModal
        draft={overlay.kind === 'event' ? overlay.draft : null}
        calendarOptions={overlay.kind === 'event' && overlay.draft.editingId ? calendarOptions : writableCalendarOptions}
        readOnly={activeEventReadOnly}
        busy={busy}
        saving={phase === 'saving'}
        onClose={() => setOverlay({ kind: 'none' })}
        onCreate={async (req) => { await createEvent(req); }}
        onUpdate={async (id, req) => { await updateEvent(id, req); }}
        onExcludeOccurrence={async (id, startsAt) => { await excludeOccurrence(id, startsAt); }}
        onDelete={async (id) => { await deleteEvent(id); }}
        onNavigateFdbUri={onNavigateFdbUri}
        onRefresh={cal.refresh}
      />

      <CalendarManageModal
        open={overlay.kind === 'manage_calendars'}
        spaceId={activeSpaceId}
        calendars={calendars}
        busy={busy}
        syncingCalendarIds={cal.syncingCalendarIds}
        onClose={() => setOverlay({ kind: 'none' })}
        onCreateCalendar={async (req) => { await createCalendar(req); }}
        onUpdateCalendar={async (id, req) => { await updateCalendar(id, req); }}
        onDeleteCalendar={async (id) => { await deleteCalendar(id); }}
        onCreateSubscription={async (req) => { await cal.createSubscription(req); }}
        onTriggerSync={async (id) => { await cal.triggerSync(id); }}
        onRefresh={cal.refresh}
      />

      <CalendarIcsModal
        open={overlay.kind === 'import_ics'}
        defaultCalendarId={defaultCalendarId ?? ''}
        calendarOptions={writableCalendarOptions}
        busy={busy}
        importing={phase === 'importing'}
        onClose={() => setOverlay({ kind: 'none' })}
        onImport={importIcs}
      />

      <CalendarConflictDrawer
        open={overlay.kind === 'conflicts'}
        conflicts={conflicts}
        calendarsById={calendarsById}
        onClose={() => setOverlay({ kind: 'none' })}
        onEditOccurrence={(occ) => void openEditOccurrence(occ)}
      />
    </PageFrame>
  );
}

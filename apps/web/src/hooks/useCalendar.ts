import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  createCalendar,
  createCalendarEvent,
  deleteCalendar,
  deleteCalendarEvent,
  exportCalendarIcs,
  getFreeBusy,
  importCalendarIcs,
  listCalendarEvents,
  listCalendars,
  updateCalendar,
  updateCalendarEvent,
} from '../api/calendar';
import { humanizeApiError } from '../api/client';
import type {
  CalendarConflict,
  CalendarEventId,
  CalendarEventOccurrence,
  CalendarEventSummary,
  CalendarId,
  CalendarSummary,
  CreateCalendarEventRequest,
  CreateCalendarRequest,
  ImportIcsResponse,
  SpaceId,
  UpdateCalendarEventRequest,
  UpdateCalendarRequest,
} from '../api/types';
import { useAppRealtime } from '../state/app-store';

export type CalendarViewMode = 'month' | 'week';
export type CalendarPhase =
  | 'idle'
  | 'loading'
  | 'saving'
  | 'importing'
  | 'exporting';

export interface CalendarDateRange {
  start: Date;
  end: Date;
  startIso: string;
  endIso: string;
}

export function startOfWeekMonday(date: Date): Date {
  const copy = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const day = copy.getDay();
  const diff = day === 0 ? -6 : 1 - day;
  copy.setDate(copy.getDate() + diff);
  copy.setHours(0, 0, 0, 0);
  return copy;
}

export function computeCalendarRange(
  anchorDate: Date,
  viewMode: CalendarViewMode,
): CalendarDateRange {
  if (viewMode === 'week') {
    const start = startOfWeekMonday(anchorDate);
    const end = new Date(start);
    end.setDate(end.getDate() + 7);
    return {
      start,
      end,
      startIso: start.toISOString(),
      endIso: end.toISOString(),
    };
  }

  const firstOfMonth = new Date(
    anchorDate.getFullYear(),
    anchorDate.getMonth(),
    1,
  );
  const start = startOfWeekMonday(firstOfMonth);
  const end = new Date(start);
  end.setDate(end.getDate() + 42);
  return {
    start,
    end,
    startIso: start.toISOString(),
    endIso: end.toISOString(),
  };
}

export function useCalendar(spaceId: SpaceId | null) {
  const { resyncEpoch } = useAppRealtime();
  const [viewMode, setViewMode] = useState<CalendarViewMode>('month');
  const [anchorDate, setAnchorDate] = useState<Date>(() => new Date());
  const [selectedCalendarId, setSelectedCalendarId] =
    useState<CalendarId | null>(null);

  const [calendars, setCalendars] = useState<CalendarSummary[]>([]);
  const [events, setEvents] = useState<CalendarEventSummary[]>([]);
  const [occurrences, setOccurrences] = useState<CalendarEventOccurrence[]>([]);
  const [conflicts, setConflicts] = useState<CalendarConflict[]>([]);
  const [phase, setPhase] = useState<CalendarPhase>('idle');
  const [error, setError] = useState<string | null>(null);

  const range = useMemo(
    () => computeCalendarRange(anchorDate, viewMode),
    [anchorDate, viewMode],
  );

  // Reset calendar filter when space changes.
  useEffect(() => {
    setSelectedCalendarId(null);
  }, [spaceId]);

  const loadData = useCallback(
    async (signal?: AbortSignal) => {
      if (!spaceId) {
        setCalendars([]);
        setEvents([]);
        setOccurrences([]);
        setConflicts([]);
        return;
      }

      setPhase('loading');
      setError(null);
      try {
        const [calList, eventList, fb] = await Promise.all([
          listCalendars(spaceId, signal),
          listCalendarEvents(
            {
              spaceId,
              calendarId: selectedCalendarId ?? undefined,
              start: range.startIso,
              end: range.endIso,
            },
            signal,
          ),
          getFreeBusy(
            {
              spaceId,
              calendarId: selectedCalendarId ?? undefined,
              start: range.startIso,
              end: range.endIso,
            },
            signal,
          ),
        ]);
        if (signal?.aborted) return;
        setCalendars(calList);
        setEvents(eventList);
        setOccurrences(fb.occurrences);
        setConflicts(fb.conflicts);
      } catch (err) {
        if (signal?.aborted) return;
        setError(humanizeApiError(err));
      } finally {
        if (!signal?.aborted) {
          setPhase('idle');
        }
      }
    },
    [range.endIso, range.startIso, selectedCalendarId, spaceId],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadData(controller.signal);
    return () => controller.abort();
  }, [loadData]);

  const lastResyncEpochRef = useRef(resyncEpoch);
  useEffect(() => {
    if (resyncEpoch === 0 || resyncEpoch === lastResyncEpochRef.current) {
      return;
    }
    lastResyncEpochRef.current = resyncEpoch;
    const controller = new AbortController();
    void loadData(controller.signal);
    return () => controller.abort();
  }, [loadData, resyncEpoch]);

  const refresh = useCallback(async () => {
    await loadData();
  }, [loadData]);

  const goToday = useCallback(() => {
    setAnchorDate(new Date());
  }, []);

  const goPrev = useCallback(() => {
    setAnchorDate((prev) => {
      const next = new Date(prev);
      if (viewMode === 'week') {
        next.setDate(next.getDate() - 7);
      } else {
        next.setMonth(next.getMonth() - 1);
      }
      return next;
    });
  }, [viewMode]);

  const goNext = useCallback(() => {
    setAnchorDate((prev) => {
      const next = new Date(prev);
      if (viewMode === 'week') {
        next.setDate(next.getDate() + 7);
      } else {
        next.setMonth(next.getMonth() + 1);
      }
      return next;
    });
  }, [viewMode]);

  const handleCreateCalendar = useCallback(
    async (req: CreateCalendarRequest): Promise<CalendarSummary> => {
      setPhase('saving');
      setError(null);
      try {
        const created = await createCalendar(req);
        await loadData();
        return created;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [loadData],
  );

  const handleUpdateCalendar = useCallback(
    async (
      id: CalendarId,
      req: UpdateCalendarRequest,
    ): Promise<CalendarSummary> => {
      setPhase('saving');
      setError(null);
      try {
        const updated = await updateCalendar(id, req);
        await loadData();
        return updated;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [loadData],
  );

  const handleDeleteCalendar = useCallback(
    async (id: CalendarId): Promise<void> => {
      setPhase('saving');
      setError(null);
      try {
        await deleteCalendar(id);
        if (selectedCalendarId === id) {
          setSelectedCalendarId(null);
        }
        await loadData();
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [loadData, selectedCalendarId],
  );

  const handleCreateEvent = useCallback(
    async (req: CreateCalendarEventRequest): Promise<CalendarEventSummary> => {
      setPhase('saving');
      setError(null);
      try {
        const created = await createCalendarEvent(req);
        await loadData();
        return created;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [loadData],
  );

  const handleUpdateEvent = useCallback(
    async (
      id: CalendarEventId,
      req: UpdateCalendarEventRequest,
    ): Promise<CalendarEventSummary> => {
      setPhase('saving');
      setError(null);
      try {
        const updated = await updateCalendarEvent(id, req);
        await loadData();
        return updated;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [loadData],
  );

  const handleDeleteEvent = useCallback(
    async (id: CalendarEventId): Promise<void> => {
      setPhase('saving');
      setError(null);
      try {
        await deleteCalendarEvent(id);
        await loadData();
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [loadData],
  );

  const handleImportIcs = useCallback(
    async (
      calendarId: CalendarId,
      icsContent: string,
    ): Promise<ImportIcsResponse> => {
      setPhase('importing');
      setError(null);
      try {
        const res = await importCalendarIcs({
          calendar_id: calendarId,
          ics_content: icsContent,
        });
        await loadData();
        return res;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [loadData],
  );

  const handleExportIcs = useCallback(
    async (calendarId: CalendarId, calendarName: string): Promise<void> => {
      setPhase('exporting');
      setError(null);
      try {
        const icsText = await exportCalendarIcs(calendarId);
        const blob = new Blob([icsText], {
          type: 'text/calendar;charset=utf-8',
        });
        const url = URL.createObjectURL(blob);
        try {
          const link = document.createElement('a');
          link.href = url;
          const safeName = calendarName.trim() || 'calendar';
          link.download = safeName.toLowerCase().endsWith('.ics')
            ? safeName
            : `${safeName}.ics`;
          document.body.appendChild(link);
          link.click();
          document.body.removeChild(link);
        } finally {
          window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [],
  );

  const conflictingEventIds = useMemo(() => {
    const ids = new Set<CalendarEventId>();
    for (const conflict of conflicts) {
      ids.add(conflict.event_a.event_id);
      ids.add(conflict.event_b.event_id);
    }
    return ids;
  }, [conflicts]);

  const eventsById = useMemo(() => {
    const map = new Map<CalendarEventId, CalendarEventSummary>();
    for (const ev of events) {
      map.set(ev.id, ev);
    }
    return map;
  }, [events]);

  const defaultCalendarId = useMemo<CalendarId | null>(() => {
    if (selectedCalendarId) return selectedCalendarId;
    return (
      calendars.find((c) => c.is_default)?.id ?? calendars[0]?.id ?? null
    );
  }, [calendars, selectedCalendarId]);

  return {
    viewMode,
    setViewMode,
    anchorDate,
    setAnchorDate,
    range,
    calendars,
    selectedCalendarId,
    setSelectedCalendarId,
    defaultCalendarId,
    events,
    eventsById,
    occurrences,
    conflicts,
    conflictingEventIds,
    phase,
    error,
    clearError: () => setError(null),
    refresh,
    goToday,
    goPrev,
    goNext,
    createCalendar: handleCreateCalendar,
    updateCalendar: handleUpdateCalendar,
    deleteCalendar: handleDeleteCalendar,
    createEvent: handleCreateEvent,
    updateEvent: handleUpdateEvent,
    deleteEvent: handleDeleteEvent,
    importIcs: handleImportIcs,
    exportIcs: handleExportIcs,
  };
}

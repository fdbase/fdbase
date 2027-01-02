import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  getCalendarEvent,
  getFreeBusy,
  listCalendarEvents,
  listCalendars,
} from '../api/calendar';
import { humanizeApiError } from '../api/client';
import type {
  CalendarConflict,
  CalendarEventId,
  CalendarEventOccurrence,
  CalendarEventSummary,
  CalendarId,
  CalendarSummary,
  SpaceId,
} from '../api/types';
import { useAppRealtime } from '../state/app-store';
import {
  addDaysLocal,
  buildConflictingOccurrenceKeys,
  startOfWeekMonday,
  type CalendarViewMode,
} from '../views/calendar/calendarHelpers';
import { useCalendarDensity } from './useCalendarDensity';
import { useCalendarMutations } from './useCalendarMutations';

export type { CalendarViewMode };
export { startOfWeekMonday };

export type CalendarPhase =
  | 'initial'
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

export function computeCalendarRange(
  anchorDate: Date,
  viewMode: CalendarViewMode,
): CalendarDateRange {
  if (viewMode === 'year') {
    const start = new Date(anchorDate.getFullYear(), 0, 1, 0, 0, 0, 0);
    const end = new Date(anchorDate.getFullYear() + 1, 0, 1, 0, 0, 0, 0);
    return {
      start,
      end,
      startIso: start.toISOString(),
      endIso: end.toISOString(),
    };
  }

  if (viewMode === 'day') {
    const start = new Date(
      anchorDate.getFullYear(),
      anchorDate.getMonth(),
      anchorDate.getDate(),
      0,
      0,
      0,
      0,
    );
    const end = addDaysLocal(start, 1);
    return {
      start,
      end,
      startIso: start.toISOString(),
      endIso: end.toISOString(),
    };
  }

  if (viewMode === 'agenda') {
    const start = new Date(
      anchorDate.getFullYear(),
      anchorDate.getMonth(),
      anchorDate.getDate(),
      0,
      0,
      0,
      0,
    );
    const end = addDaysLocal(start, 30);
    return {
      start,
      end,
      startIso: start.toISOString(),
      endIso: end.toISOString(),
    };
  }

  if (viewMode === 'week') {
    const start = startOfWeekMonday(anchorDate);
    const end = addDaysLocal(start, 7);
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
  const end = addDaysLocal(start, 42);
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
  const [densityRefreshKey, setDensityRefreshKey] = useState(0);
  const [truncated, setTruncated] = useState(false);
  const [phase, setPhase] = useState<CalendarPhase>('initial');
  const [error, setError] = useState<string | null>(null);
  const [showLunar, setShowLunar] = useState(true);
  const toggleShowLunar = useCallback(() => setShowLunar((v) => !v), []);

  const range = useMemo(
    () => computeCalendarRange(anchorDate, viewMode),
    [anchorDate, viewMode],
  );

  useEffect(() => {
    setSelectedCalendarId(null);
    setPhase(spaceId ? 'initial' : 'idle');
  }, [spaceId]);

  const loadData = useCallback(
    async (signal?: AbortSignal) => {
      if (!spaceId) {
        setCalendars([]);
        setEvents([]);
        setOccurrences([]);
        setConflicts([]);
        setTruncated(false);
        setPhase('idle');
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
        setTruncated(Boolean(fb.truncated));
        setDensityRefreshKey((k) => k + 1);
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
      if (viewMode === 'year') next.setFullYear(next.getFullYear() - 1);
      else if (viewMode === 'day') next.setDate(next.getDate() - 1);
      else if (viewMode === 'week') next.setDate(next.getDate() - 7);
      else if (viewMode === 'agenda') next.setDate(next.getDate() - 30);
      else next.setMonth(next.getMonth() - 1);
      return next;
    });
  }, [viewMode]);

  const goNext = useCallback(() => {
    setAnchorDate((prev) => {
      const next = new Date(prev);
      if (viewMode === 'year') next.setFullYear(next.getFullYear() + 1);
      else if (viewMode === 'day') next.setDate(next.getDate() + 1);
      else if (viewMode === 'week') next.setDate(next.getDate() + 7);
      else if (viewMode === 'agenda') next.setDate(next.getDate() + 30);
      else next.setMonth(next.getMonth() + 1);
      return next;
    });
  }, [viewMode]);

  const eventsById = useMemo(() => {
    const map = new Map<CalendarEventId, CalendarEventSummary>();
    for (const ev of events) {
      map.set(ev.id, ev);
    }
    return map;
  }, [events]);

  const calendarsById = useMemo(() => {
    const map = new Map<CalendarId, CalendarSummary>();
    for (const cal of calendars) {
      map.set(cal.id, cal);
    }
    return map;
  }, [calendars]);

  const resolveFullEvent = useCallback(
    async (
      eventId: CalendarEventId,
      forceFetch = false,
    ): Promise<CalendarEventSummary> => {
      if (!forceFetch) {
        const cached = eventsById.get(eventId);
        if (cached) return cached;
      }
      return getCalendarEvent(eventId);
    },
    [eventsById],
  );

  const mutations = useCalendarMutations({
    spaceId,
    calendars,
    setCalendars,
    selectedCalendarId,
    setSelectedCalendarId,
    setPhase,
    setError,
    loadData,
    resolveFullEvent,
  });

  const conflictingOccurrenceKeys = useMemo(
    () => buildConflictingOccurrenceKeys(conflicts),
    [conflicts],
  );

  const conflictingEventIds = useMemo(() => {
    const ids = new Set<CalendarEventId>();
    for (const conflict of conflicts) {
      ids.add(conflict.event_a.event_id);
      ids.add(conflict.event_b.event_id);
    }
    return ids;
  }, [conflicts]);

  const defaultCalendarId = useMemo<CalendarId | null>(() => {
    const writable = calendars.filter((c) => !c.read_only);
    if (selectedCalendarId && writable.some((c) => c.id === selectedCalendarId)) return selectedCalendarId;
    return writable.find((c) => c.is_default)?.id ?? writable[0]?.id ?? calendars[0]?.id ?? null;
  }, [calendars, selectedCalendarId]);

  const density = useCalendarDensity({
    spaceId,
    selectedCalendarId,
    anchorDate,
    occurrences,
    refreshKey: densityRefreshKey,
  });

  return {
    viewMode,
    setViewMode,
    anchorDate,
    setAnchorDate,
    range,
    calendars,
    calendarsById,
    selectedCalendarId,
    setSelectedCalendarId,
    defaultCalendarId,
    events,
    eventsById,
    occurrences,
    conflicts,
    conflictingOccurrenceKeys,
    conflictingEventIds,
    ...density,
    truncated,
    phase,
    error,
    clearError: () => setError(null),
    refresh,
    goToday,
    goPrev,
    goNext,
    resolveFullEvent,
    showLunar,
    toggleShowLunar,
    ...mutations,
  };
}

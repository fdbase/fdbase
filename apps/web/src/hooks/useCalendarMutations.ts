import { useCallback, type Dispatch, type SetStateAction } from 'react';
import {
  createCalendar,
  createCalendarEvent,
  deleteCalendar,
  deleteCalendarEvent,
  ensureDefaultCalendar as ensureDefaultCalendarApi,
  exportCalendarIcs,
  getCalendarFreeSlots,
  importCalendarIcs,
  updateCalendar,
  updateCalendarEvent,
  type GetFreeSlotsParams,
} from '../api/calendar';
import { humanizeApiError } from '../api/client';
import type {
  CalendarEventId,
  CalendarEventSummary,
  CalendarId,
  CalendarSummary,
  CreateCalendarEventRequest,
  CreateCalendarRequest,
  FreeSlotsResponse,
  ImportIcsResponse,
  SpaceId,
  UpdateCalendarEventRequest,
  UpdateCalendarRequest,
} from '../api/types';
import type { CalendarPhase } from './useCalendar';

export interface UseCalendarMutationsParams {
  spaceId: SpaceId | null;
  selectedCalendarId: CalendarId | null;
  setSelectedCalendarId: Dispatch<SetStateAction<CalendarId | null>>;
  setPhase: Dispatch<SetStateAction<CalendarPhase>>;
  setError: Dispatch<SetStateAction<string | null>>;
  loadData: (signal?: AbortSignal) => Promise<void>;
  resolveFullEvent: (
    eventId: CalendarEventId,
    forceFetch?: boolean,
  ) => Promise<CalendarEventSummary>;
}

export function useCalendarMutations({
  spaceId,
  selectedCalendarId,
  setSelectedCalendarId,
  setPhase,
  setError,
  loadData,
  resolveFullEvent,
}: UseCalendarMutationsParams) {
  const ensureDefaultCalendar = useCallback(async (): Promise<CalendarSummary> => {
    if (!spaceId) {
      throw new Error('请先选择工作空间');
    }
    setPhase('saving');
    setError(null);
    try {
      let ensured: CalendarSummary;
      try {
        ensured = await ensureDefaultCalendarApi(spaceId);
      } catch {
        ensured = await createCalendar({
          space_id: spaceId,
          name: '默认日历',
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        });
      }
      await loadData();
      return ensured;
    } catch (err) {
      setError(humanizeApiError(err));
      throw err;
    } finally {
      setPhase('idle');
    }
  }, [loadData, setError, setPhase, spaceId]);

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
    [loadData, setError, setPhase],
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
    [loadData, setError, setPhase],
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
    [loadData, selectedCalendarId, setError, setPhase, setSelectedCalendarId],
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
    [loadData, setError, setPhase],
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
    [loadData, setError, setPhase],
  );

  const handleExcludeOccurrence = useCallback(
    async (
      eventId: CalendarEventId,
      occurrenceStartsAt: string,
    ): Promise<CalendarEventSummary> => {
      setPhase('saving');
      setError(null);
      try {
        const full = await resolveFullEvent(eventId);
        const existing = full.exdates ?? [];
        const nextExdates = existing.includes(occurrenceStartsAt)
          ? existing
          : [...existing, occurrenceStartsAt];
        const updated = await updateCalendarEvent(eventId, {
          exdates: nextExdates,
        });
        await loadData();
        return updated;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [loadData, resolveFullEvent, setError, setPhase],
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
    [loadData, setError, setPhase],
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
    [loadData, setError, setPhase],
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
    [setError, setPhase],
  );

  const findFreeSlots = useCallback(
    async (
      params: Omit<GetFreeSlotsParams, 'spaceId'>,
    ): Promise<FreeSlotsResponse> => {
      if (!spaceId) {
        throw new Error('请先选择工作空间');
      }
      return getCalendarFreeSlots({ ...params, spaceId });
    },
    [spaceId],
  );

  return {
    ensureDefaultCalendar,
    createCalendar: handleCreateCalendar,
    updateCalendar: handleUpdateCalendar,
    deleteCalendar: handleDeleteCalendar,
    createEvent: handleCreateEvent,
    updateEvent: handleUpdateEvent,
    excludeOccurrence: handleExcludeOccurrence,
    deleteEvent: handleDeleteEvent,
    importIcs: handleImportIcs,
    exportIcs: handleExportIcs,
    findFreeSlots,
  };
}

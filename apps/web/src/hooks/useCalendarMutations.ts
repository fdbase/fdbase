import { useCallback, useState, type Dispatch, type SetStateAction } from 'react';
import {
  createCalendar,
  createCalendarEvent,
  createIcsSubscription,
  deleteCalendar,
  deleteCalendarEvent,
  ensureDefaultCalendar as ensureDefaultCalendarApi,
  exportCalendarIcs,
  getCalendarFreeSlots,
  importCalendarIcs,
  triggerCalendarSync,
  updateCalendar,
  updateCalendarEvent,
  type CreateIcsSubscriptionRequest,
  type GetFreeSlotsParams,
  type TriggerCalendarSyncResponse,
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
  calendars: readonly CalendarSummary[];
  setCalendars: Dispatch<SetStateAction<CalendarSummary[]>>;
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
  calendars,
  setCalendars,
  selectedCalendarId,
  setSelectedCalendarId,
  setPhase,
  setError,
  loadData,
  resolveFullEvent,
}: UseCalendarMutationsParams) {
  const [syncingCalendarIds, setSyncingCalendarIds] = useState<Set<CalendarId>>(() => new Set());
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

  const handleCreateSubscription = useCallback(
    async (req: CreateIcsSubscriptionRequest): Promise<CalendarSummary> => {
      setPhase('saving');
      setError(null);
      try { const created = await createIcsSubscription(req); await loadData(); return created; }
      catch (err) { setError(humanizeApiError(err)); throw err; }
      finally { setPhase('idle'); }
    },
    [loadData, setError, setPhase],
  );

  const handleTriggerSync = useCallback(
    async (id: CalendarId): Promise<TriggerCalendarSyncResponse> => {
      setSyncingCalendarIds((prev) => new Set(prev).add(id));
      setError(null);
      try { const res = await triggerCalendarSync(id); await loadData(); return res; }
      catch (err) { setError(humanizeApiError(err)); throw err; }
      finally { setSyncingCalendarIds((prev) => { const n = new Set(prev); n.delete(id); return n; }); }
    },
    [loadData, setError],
  );

  const handleToggleVisibility = useCallback(
    async (id: CalendarId): Promise<void> => {
      const target = calendars.find((c) => c.id === id);
      if (!target) return;
      const cur = target.is_visible !== false;
      setCalendars((prev) => prev.map((c) => (c.id === id ? { ...c, is_visible: !cur } : c)));
      setError(null);
      try { await updateCalendar(id, { is_visible: !cur }); setSelectedCalendarId(null); await loadData(); }
      catch (err) {
        setCalendars((prev) => prev.map((c) => (c.id === id ? { ...c, is_visible: cur } : c)));
        setError(humanizeApiError(err));
      }
    },
    [calendars, loadData, setCalendars, setError, setSelectedCalendarId],
  );

  const handleShowAllCalendars = useCallback(async (): Promise<void> => {
    const hidden = calendars.filter((c) => c.is_visible === false);
    setSelectedCalendarId(null);
    if (hidden.length === 0) return;
    setCalendars((prev) => prev.map((c) => ({ ...c, is_visible: true })));
    setError(null);
    try { await Promise.all(hidden.map((c) => updateCalendar(c.id, { is_visible: true }))); await loadData(); }
    catch (err) { setError(humanizeApiError(err)); await loadData(); }
  }, [calendars, loadData, setCalendars, setError, setSelectedCalendarId]);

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
    createSubscription: handleCreateSubscription,
    triggerSync: handleTriggerSync,
    syncingCalendarIds,
    toggleCalendarVisibility: handleToggleVisibility,
    showAllCalendars: handleShowAllCalendars,
    createEvent: handleCreateEvent,
    updateEvent: handleUpdateEvent,
    excludeOccurrence: handleExcludeOccurrence,
    deleteEvent: handleDeleteEvent,
    importIcs: handleImportIcs,
    exportIcs: handleExportIcs,
    findFreeSlots,
  };
}

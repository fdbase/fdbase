import type {
  CreateIcsSubscriptionRequest,
  TriggerCalendarSyncResponse,
} from '@fdbase/api-client';
import { apiFetch, apiFetchRaw } from './client';
import type {
  CalendarDensityGranularity,
  CalendarDensityResponse,
  CalendarEventId,
  CalendarEventSummary,
  CalendarId,
  CalendarSummary,
  CreateCalendarEventRequest,
  CreateCalendarRequest,
  FreeBusyResponse,
  FreeSlotsResponse,
  ImportIcsRequest,
  ImportIcsResponse,
  SpaceId,
  UpdateCalendarEventRequest,
  UpdateCalendarRequest,
} from './types';

export type { CreateIcsSubscriptionRequest, TriggerCalendarSyncResponse };

function buildQuery(
  params: Record<string, string | number | undefined | null>,
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') {
      search.set(key, String(value));
    }
  }
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}

export function listCalendars(
  spaceId: SpaceId,
  signal?: AbortSignal,
): Promise<CalendarSummary[]> {
  const qs = buildQuery({ space_id: spaceId });
  return apiFetch<CalendarSummary[]>(`/api/v1/calendar/calendars${qs}`, {
    method: 'GET',
    signal,
  });
}

export function ensureDefaultCalendar(
  spaceId: SpaceId,
  signal?: AbortSignal,
): Promise<CalendarSummary> {
  return apiFetch<CalendarSummary>('/api/v1/calendar/calendars/ensure-default', {
    method: 'POST',
    body: JSON.stringify({ space_id: spaceId }),
    signal,
  });
}

export function createCalendar(
  req: CreateCalendarRequest,
  signal?: AbortSignal,
): Promise<CalendarSummary> {
  return apiFetch<CalendarSummary>('/api/v1/calendar/calendars', {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
  });
}

export function updateCalendar(
  id: CalendarId,
  req: UpdateCalendarRequest,
  signal?: AbortSignal,
): Promise<CalendarSummary> {
  return apiFetch<CalendarSummary>(
    `/api/v1/calendar/calendars/${encodeURIComponent(id)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export function deleteCalendar(
  id: CalendarId,
  signal?: AbortSignal,
): Promise<void> {
  return apiFetch<void>(
    `/api/v1/calendar/calendars/${encodeURIComponent(id)}`,
    {
      method: 'DELETE',
      signal,
    },
  );
}

export function createIcsSubscription(
  req: CreateIcsSubscriptionRequest,
  signal?: AbortSignal,
): Promise<CalendarSummary> {
  return apiFetch<CalendarSummary>('/api/v1/calendar/subscriptions', {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
  });
}

export function triggerCalendarSync(
  id: CalendarId,
  signal?: AbortSignal,
): Promise<TriggerCalendarSyncResponse> {
  return apiFetch<TriggerCalendarSyncResponse>(
    `/api/v1/calendar/calendars/${encodeURIComponent(id)}/sync`,
    {
      method: 'POST',
      signal,
    },
  );
}

export interface ListCalendarEventsParams {
  spaceId: SpaceId;
  calendarId?: CalendarId;
  calendarIds?: CalendarId[];
  includeHidden?: boolean;
  start?: string;
  end?: string;
}

export function listCalendarEvents(
  params: ListCalendarEventsParams,
  signal?: AbortSignal,
): Promise<CalendarEventSummary[]> {
  const qs = buildQuery({
    space_id: params.spaceId,
    calendar_id: params.calendarId,
    calendar_ids: params.calendarIds?.length
      ? params.calendarIds.join(',')
      : undefined,
    include_hidden: params.includeHidden ? 'true' : undefined,
    start: params.start,
    end: params.end,
  });
  return apiFetch<CalendarEventSummary[]>(`/api/v1/calendar/events${qs}`, {
    method: 'GET',
    signal,
  });
}

export function getCalendarEvent(
  id: CalendarEventId,
  signal?: AbortSignal,
): Promise<CalendarEventSummary> {
  return apiFetch<CalendarEventSummary>(
    `/api/v1/calendar/events/${encodeURIComponent(id)}`,
    {
      method: 'GET',
      signal,
    },
  );
}

export interface GetFreeBusyParams {
  spaceId: SpaceId;
  start: string;
  end: string;
  calendarId?: CalendarId;
  calendarIds?: CalendarId[];
  includeHidden?: boolean;
}

export function getFreeBusy(
  params: GetFreeBusyParams,
  signal?: AbortSignal,
): Promise<FreeBusyResponse> {
  const qs = buildQuery({
    space_id: params.spaceId,
    start: params.start,
    end: params.end,
    calendar_id: params.calendarId,
    calendar_ids: params.calendarIds?.length
      ? params.calendarIds.join(',')
      : undefined,
    include_hidden: params.includeHidden ? 'true' : undefined,
  });
  return apiFetch<FreeBusyResponse>(`/api/v1/calendar/freebusy${qs}`, {
    method: 'GET',
    signal,
  });
}

export interface GetFreeSlotsParams {
  spaceId: SpaceId;
  start: string;
  end: string;
  durationMinutes?: number;
  calendarId?: CalendarId;
  timezone?: string;
  workStartHour?: number;
  workEndHour?: number;
  maxResults?: number;
}

export function getCalendarFreeSlots(
  params: GetFreeSlotsParams,
  signal?: AbortSignal,
): Promise<FreeSlotsResponse> {
  const qs = buildQuery({
    space_id: params.spaceId,
    start: params.start,
    end: params.end,
    duration_minutes: params.durationMinutes ?? 30,
    calendar_id: params.calendarId,
    timezone: params.timezone,
    work_start_hour: params.workStartHour,
    work_end_hour: params.workEndHour,
    max_results: params.maxResults,
  });
  return apiFetch<FreeSlotsResponse>(`/api/v1/calendar/free-slots${qs}`, {
    method: 'GET',
    signal,
  });
}

export function createCalendarEvent(
  req: CreateCalendarEventRequest,
  signal?: AbortSignal,
): Promise<CalendarEventSummary> {
  return apiFetch<CalendarEventSummary>('/api/v1/calendar/events', {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
  });
}

export function updateCalendarEvent(
  id: CalendarEventId,
  req: UpdateCalendarEventRequest,
  signal?: AbortSignal,
): Promise<CalendarEventSummary> {
  return apiFetch<CalendarEventSummary>(
    `/api/v1/calendar/events/${encodeURIComponent(id)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export function deleteCalendarEvent(
  id: CalendarEventId,
  signal?: AbortSignal,
): Promise<void> {
  return apiFetch<void>(`/api/v1/calendar/events/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    signal,
  });
}

export function importCalendarIcs(
  req: ImportIcsRequest,
  signal?: AbortSignal,
): Promise<ImportIcsResponse> {
  return apiFetch<ImportIcsResponse>('/api/v1/calendar/import.ics', {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
  });
}

export async function exportCalendarIcs(
  calendarId: CalendarId,
  signal?: AbortSignal,
): Promise<string> {
  const res = await apiFetchRaw(
    `/api/v1/calendar/calendars/${encodeURIComponent(calendarId)}/export.ics`,
    {
      method: 'GET',
      headers: { Accept: 'text/calendar, text/plain' },
      signal,
    },
  );
  return res.text();
}

export interface GetCalendarDensityParams {
  spaceId: SpaceId;
  start: string;
  end: string;
  granularity?: CalendarDensityGranularity;
  calendarId?: CalendarId;
  calendarIds?: CalendarId[];
  includeHidden?: boolean;
  timezone?: string;
}

export function getCalendarDensity(
  params: GetCalendarDensityParams,
  signal?: AbortSignal,
): Promise<CalendarDensityResponse> {
  const qs = buildQuery({
    space_id: params.spaceId,
    start: params.start,
    end: params.end,
    granularity: params.granularity,
    calendar_id: params.calendarId,
    calendar_ids: params.calendarIds?.length
      ? params.calendarIds.join(',')
      : undefined,
    include_hidden: params.includeHidden ? 'true' : undefined,
    timezone: params.timezone,
  });
  return apiFetch<CalendarDensityResponse>(`/api/v1/calendar/density${qs}`, {
    method: 'GET',
    signal,
  });
}

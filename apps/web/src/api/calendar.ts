import { ApiRequestError, apiFetch, getStoredToken } from './client';
import type {
  CalendarEventId,
  CalendarEventSummary,
  CalendarId,
  CalendarSummary,
  CreateCalendarEventRequest,
  CreateCalendarRequest,
  FreeBusyResponse,
  ImportIcsRequest,
  ImportIcsResponse,
  SpaceId,
  UpdateCalendarEventRequest,
  UpdateCalendarRequest,
} from './types';

function buildQuery(
  params: Record<string, string | undefined | null>,
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') {
      search.set(key, value);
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

export interface ListCalendarEventsParams {
  spaceId: SpaceId;
  calendarId?: CalendarId;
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
    start: params.start,
    end: params.end,
  });
  return apiFetch<CalendarEventSummary[]>(`/api/v1/calendar/events${qs}`, {
    method: 'GET',
    signal,
  });
}

export interface GetFreeBusyParams {
  spaceId: SpaceId;
  start: string;
  end: string;
  calendarId?: CalendarId;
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
  });
  return apiFetch<FreeBusyResponse>(`/api/v1/calendar/freebusy${qs}`, {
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
  const headers = new Headers({
    Accept: 'text/calendar, text/plain',
  });
  const token = getStoredToken();
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  const res = await fetch(
    `/api/v1/calendar/calendars/${encodeURIComponent(calendarId)}/export.ics`,
    {
      method: 'GET',
      headers,
      signal,
    },
  );
  if (!res.ok) {
    let code = `http_${res.status}`;
    let message = res.statusText || `HTTP ${res.status}`;
    try {
      const parsed = (await res.json()) as {
        code?: unknown;
        message?: unknown;
      };
      if (typeof parsed.code === 'string') code = parsed.code;
      if (typeof parsed.message === 'string') message = parsed.message;
    } catch {
      // Keep HTTP status fallback.
    }
    throw new ApiRequestError(res.status, code, message);
  }
  return res.text();
}

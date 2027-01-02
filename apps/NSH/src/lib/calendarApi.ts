/**
 * Core Calendar HTTP API methods (`/api/v1/calendar/*`), wired into `apiClient`.
 */
import type {
  CalDavConnectRequest,
  CalDavDiscoverRequest,
  CalDavDiscoverResponse,
  CalendarDensityGranularity,
  CalendarDensityResponse,
  CalendarEventSummary,
  CalendarSummary,
  CreateCalendarEventRequest,
  CreateCalendarRequest,
  CreateIcsSubscriptionRequest,
  FindFreeSlotsResponse,
  FreeBusyResponse,
  ImportIcsRequest,
  ImportIcsResponse,
  ProjectTableToCalendarRequest,
  ProjectTableToCalendarResponse,
  StartCalendarEventMeetingRequest,
  StartCalendarEventMeetingResponse,
  TriggerCalendarSyncResponse,
  UpdateCalendarEventRequest,
  UpdateCalendarRequest,
} from "./calendarTypes";

const LINKED_MEETING_URI_RE = /^fdb:\/\/[^/]+\/meetings\/meeting\/[^/?#]+/i;

export function findLinkedMeetingUri(uris?: readonly string[] | null): string | null {
  if (!uris) return null;
  for (const raw of uris) {
    const trimmed = raw.trim();
    if (LINKED_MEETING_URI_RE.test(trimmed)) return trimmed;
  }
  return null;
}

export interface CalendarApiTransport {
  request: <T>(
    method: string,
    path: string,
    body?: unknown,
    opts?: { signal?: AbortSignal; headers?: Record<string, string>; rawBody?: BodyInit },
  ) => Promise<T>;
  requestText: (
    method: string,
    path: string,
    opts?: { signal?: AbortSignal; accept?: string },
  ) => Promise<string>;
}

export function createCalendarApi(transport: CalendarApiTransport) {
  const { request, requestText } = transport;

  return {
    listCalendars: async (spaceId: string, signal?: AbortSignal): Promise<CalendarSummary[]> => {
      const raw = await request<
        CalendarSummary[] | { calendars?: CalendarSummary[]; items?: CalendarSummary[] }
      >("GET", `/api/v1/calendar/calendars?space_id=${encodeURIComponent(spaceId)}`, undefined, {
        signal,
      });
      if (Array.isArray(raw)) return raw;
      return raw.calendars ?? raw.items ?? [];
    },

    createCalendar: (body: CreateCalendarRequest) =>
      request<CalendarSummary>("POST", "/api/v1/calendar/calendars", body),

    ensureDefaultCalendar: (spaceId: string) =>
      request<CalendarSummary>("POST", "/api/v1/calendar/calendars/ensure-default", {
        space_id: spaceId,
      }),

    updateCalendar: (calendarId: string, body: UpdateCalendarRequest) =>
      request<CalendarSummary>(
        "PATCH",
        `/api/v1/calendar/calendars/${encodeURIComponent(calendarId)}`,
        body,
      ),

    deleteCalendar: (calendarId: string) =>
      request<void>("DELETE", `/api/v1/calendar/calendars/${encodeURIComponent(calendarId)}`),

    createIcsSubscription: (body: CreateIcsSubscriptionRequest) =>
      request<CalendarSummary>("POST", "/api/v1/calendar/subscriptions", body),

    triggerCalendarSync: (calendarId: string) =>
      request<TriggerCalendarSyncResponse>(
        "POST",
        `/api/v1/calendar/calendars/${encodeURIComponent(calendarId)}/sync`,
      ),

    discoverCaldavCalendars: (body: CalDavDiscoverRequest, signal?: AbortSignal) =>
      request<CalDavDiscoverResponse>("POST", "/api/v1/calendar/caldav/discover", body, {
        signal,
      }),

    connectCaldavCalendar: (body: CalDavConnectRequest, signal?: AbortSignal) =>
      request<CalendarSummary>("POST", "/api/v1/calendar/caldav/connect", body, {
        signal,
      }),

    startCalendarEventMeeting: (
      eventId: string,
      body: StartCalendarEventMeetingRequest = {},
      signal?: AbortSignal,
    ) =>
      request<StartCalendarEventMeetingResponse>(
        "POST",
        `/api/v1/calendar/events/${encodeURIComponent(eventId)}/start-meeting`,
        body,
        { signal },
      ),

    projectTableToCalendar: (
      tableId: string,
      body: ProjectTableToCalendarRequest,
      signal?: AbortSignal,
    ) =>
      request<ProjectTableToCalendarResponse>(
        "POST",
        `/api/v1/calendar/tables/${encodeURIComponent(tableId)}/project`,
        body,
        { signal },
      ),

    listCalendarEvents: async (
      params: {
        space_id: string;
        calendar_id?: string;
        calendar_ids?: string[];
        include_hidden?: boolean;
        start?: string;
        end?: string;
      },
      signal?: AbortSignal,
    ): Promise<CalendarEventSummary[]> => {
      const qs = new URLSearchParams();
      qs.set("space_id", params.space_id);
      if (params.calendar_id) qs.set("calendar_id", params.calendar_id);
      if (params.calendar_ids && params.calendar_ids.length > 0) {
        qs.set("calendar_ids", params.calendar_ids.join(","));
      }
      if (params.include_hidden) qs.set("include_hidden", "true");
      if (params.start) qs.set("start", params.start);
      if (params.end) qs.set("end", params.end);
      const raw = await request<
        CalendarEventSummary[] | { events?: CalendarEventSummary[]; items?: CalendarEventSummary[] }
      >("GET", `/api/v1/calendar/events?${qs.toString()}`, undefined, { signal });
      if (Array.isArray(raw)) return raw;
      return raw.events ?? raw.items ?? [];
    },

    getCalendarEvent: (eventId: string, signal?: AbortSignal) =>
      request<CalendarEventSummary>(
        "GET",
        `/api/v1/calendar/events/${encodeURIComponent(eventId)}`,
        undefined,
        { signal },
      ),

    createCalendarEvent: (body: CreateCalendarEventRequest) =>
      request<CalendarEventSummary>("POST", "/api/v1/calendar/events", body),

    updateCalendarEvent: (eventId: string, body: UpdateCalendarEventRequest) =>
      request<CalendarEventSummary>(
        "PATCH",
        `/api/v1/calendar/events/${encodeURIComponent(eventId)}`,
        body,
      ),

    deleteCalendarEvent: (eventId: string) =>
      request<void>("DELETE", `/api/v1/calendar/events/${encodeURIComponent(eventId)}`),

    getCalendarFreeBusy: (
      params: {
        space_id: string;
        start: string;
        end: string;
        calendar_id?: string;
        calendar_ids?: string[];
        include_hidden?: boolean;
      },
      signal?: AbortSignal,
    ) => {
      const qs = new URLSearchParams();
      qs.set("space_id", params.space_id);
      qs.set("start", params.start);
      qs.set("end", params.end);
      if (params.calendar_id) qs.set("calendar_id", params.calendar_id);
      if (params.calendar_ids && params.calendar_ids.length > 0) {
        qs.set("calendar_ids", params.calendar_ids.join(","));
      }
      if (params.include_hidden) qs.set("include_hidden", "true");
      return request<FreeBusyResponse>(
        "GET",
        `/api/v1/calendar/freebusy?${qs.toString()}`,
        undefined,
        { signal },
      );
    },

    findCalendarFreeSlots: (
      params: {
        space_id: string;
        start: string;
        end: string;
        duration_minutes?: number;
        calendar_id?: string;
        timezone?: string;
        work_start_hour?: number;
        work_end_hour?: number;
        max_results?: number;
      },
      signal?: AbortSignal,
    ) => {
      const qs = new URLSearchParams();
      qs.set("space_id", params.space_id);
      qs.set("start", params.start);
      qs.set("end", params.end);
      qs.set("duration_minutes", String(params.duration_minutes ?? 30));
      if (params.calendar_id) qs.set("calendar_id", params.calendar_id);
      if (params.timezone) qs.set("timezone", params.timezone);
      if (params.work_start_hour !== undefined) {
        qs.set("work_start_hour", String(params.work_start_hour));
      }
      if (params.work_end_hour !== undefined) {
        qs.set("work_end_hour", String(params.work_end_hour));
      }
      if (params.max_results !== undefined) {
        qs.set("max_results", String(params.max_results));
      }
      return request<FindFreeSlotsResponse>(
        "GET",
        `/api/v1/calendar/free-slots?${qs.toString()}`,
        undefined,
        { signal },
      );
    },

    importCalendarIcs: (body: ImportIcsRequest) =>
      request<ImportIcsResponse>("POST", "/api/v1/calendar/import.ics", body),

    exportCalendarIcs: (calendarId: string, signal?: AbortSignal) =>
      requestText(
        "GET",
        `/api/v1/calendar/calendars/${encodeURIComponent(calendarId)}/export.ics`,
        { signal, accept: "text/calendar, text/plain" },
      ),

    getCalendarDensity: (
      params: {
        space_id: string;
        start: string;
        end: string;
        granularity?: CalendarDensityGranularity;
        calendar_id?: string;
        calendar_ids?: string[];
        include_hidden?: boolean;
        timezone?: string;
      },
      signal?: AbortSignal,
    ) => {
      const qs = new URLSearchParams();
      qs.set("space_id", params.space_id);
      qs.set("start", params.start);
      qs.set("end", params.end);
      if (params.granularity) qs.set("granularity", params.granularity);
      if (params.calendar_id) qs.set("calendar_id", params.calendar_id);
      if (params.calendar_ids && params.calendar_ids.length > 0) {
        qs.set("calendar_ids", params.calendar_ids.join(","));
      }
      if (params.include_hidden) qs.set("include_hidden", "true");
      if (params.timezone) qs.set("timezone", params.timezone);
      return request<CalendarDensityResponse>(
        "GET",
        `/api/v1/calendar/density?${qs.toString()}`,
        undefined,
        { signal },
      );
    },
  };
}

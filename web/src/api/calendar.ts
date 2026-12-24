import {
  ApiError,
  extractErrorMessage,
  requestJSON,
  signalInit,
  unwrapItems,
  type ApiRequestOptions,
} from "../lib/http.ts";
import type {
  Calendar,
  CalendarEvent,
  CalendarRecurrenceScope,
  CreateCalendarEventRequest,
  CreateCalendarRequest,
  EventOccurrence,
  FindSlotsRequest,
  FindSlotsResponse,
  FreeBusyRequest,
  FreeBusyResponse,
  ImportICSRequest,
  ImportICSResponse,
  ListCalendarEventsParams,
  ListCalendarEventsResponse,
  UpdateCalendarEventRequest,
  UpdateCalendarRequest,
} from "../types/calendar.ts";

function normalizeCalendar(raw: Calendar): Calendar {
  return {
    ...raw,
    description: raw.description ?? "",
    color_token: raw.color_token || "accent",
    timezone: raw.timezone || "UTC",
    visibility: raw.visibility || "private",
    provider: raw.provider || "local",
    is_read_only: Boolean(raw.is_read_only),
  };
}

function normalizeEvent(raw: CalendarEvent): CalendarEvent {
  return {
    ...raw,
    description: raw.description ?? "",
    location: raw.location ?? "",
    conference_url: raw.conference_url ?? "",
    rrule: raw.rrule ?? "",
    exdates: raw.exdates ?? [],
    attendees: raw.attendees ?? [],
    linked_uris: raw.linked_uris ?? [],
    reminder_minutes: raw.reminder_minutes ?? [],
    trust_level: raw.trust_level || "internal",
    status: raw.status || "confirmed",
    transparency: raw.transparency || "opaque",
  };
}

function normalizeOccurrence(raw: EventOccurrence): EventOccurrence {
  return {
    ...raw,
    description: raw.description ?? "",
    location: raw.location ?? "",
    conference_url: raw.conference_url ?? "",
    color_token: raw.color_token || "accent",
    rrule: raw.rrule ?? "",
    attendees: raw.attendees ?? [],
    linked_uris: raw.linked_uris ?? [],
    reminder_minutes: raw.reminder_minutes ?? [],
    trust_level: raw.trust_level || "internal",
    status: raw.status || "confirmed",
    transparency: raw.transparency || "opaque",
  };
}

export const calendarApi = {
  getCalendarExportIcsUrl(calendarId: string, opts?: { start?: string; end?: string }): string {
    const params = new URLSearchParams();
    if (opts?.start?.trim()) params.set("start", opts.start.trim());
    if (opts?.end?.trim()) params.set("end", opts.end.trim());
    const qs = params.toString();
    return `/api/v1/calendar/calendars/${encodeURIComponent(calendarId)}/export.ics${qs ? `?${qs}` : ""}`;
  },

  async listCalendars(
    opts?: ApiRequestOptions & { space_slug?: string; space_id?: string },
  ): Promise<Calendar[]> {
    const params = new URLSearchParams();
    if (opts?.space_slug?.trim()) params.set("space_slug", opts.space_slug.trim());
    if (opts?.space_id?.trim()) params.set("space_id", opts.space_id.trim());
    const qs = params.toString();
    const data = await requestJSON<{ items?: Calendar[] } | Calendar[]>(
      `/api/v1/calendar/calendars${qs ? `?${qs}` : ""}`,
      signalInit(opts),
    );
    return unwrapItems(data).map(normalizeCalendar);
  },

  async createCalendar(input: CreateCalendarRequest): Promise<Calendar> {
    const data = await requestJSON<Calendar>("/api/v1/calendar/calendars", {
      method: "POST",
      body: JSON.stringify(input),
    });
    return normalizeCalendar(data);
  },

  async getCalendar(id: string, opts?: ApiRequestOptions): Promise<Calendar> {
    const data = await requestJSON<Calendar>(
      `/api/v1/calendar/calendars/${encodeURIComponent(id)}`,
      signalInit(opts),
    );
    return normalizeCalendar(data);
  },

  async updateCalendar(id: string, patch: UpdateCalendarRequest): Promise<Calendar> {
    const data = await requestJSON<Calendar>(
      `/api/v1/calendar/calendars/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        body: JSON.stringify(patch),
      },
    );
    return normalizeCalendar(data);
  },

  async deleteCalendar(id: string): Promise<{ deleted: boolean; id: string }> {
    return requestJSON<{ deleted: boolean; id: string }>(
      `/api/v1/calendar/calendars/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
  },

  async listCalendarEvents(
    params: ListCalendarEventsParams,
    opts?: ApiRequestOptions,
  ): Promise<ListCalendarEventsResponse> {
    const qs = new URLSearchParams();
    qs.set("start", params.start);
    qs.set("end", params.end);
    if (params.calendar_ids && params.calendar_ids.length > 0) {
      qs.set("calendar_ids", params.calendar_ids.join(","));
    }
    if (params.space_slug?.trim()) qs.set("space_slug", params.space_slug.trim());
    if (params.space_id?.trim()) qs.set("space_id", params.space_id.trim());
    if (params.timezone?.trim()) qs.set("timezone", params.timezone.trim());
    if (params.q?.trim()) qs.set("q", params.q.trim());
    if (params.include_cancelled) qs.set("include_cancelled", "true");

    const data = await requestJSON<ListCalendarEventsResponse>(
      `/api/v1/calendar/events?${qs.toString()}`,
      signalInit(opts),
    );
    return {
      items: (data.items ?? []).map(normalizeOccurrence),
      window_start: data.window_start,
      window_end: data.window_end,
      timezone: data.timezone,
    };
  },

  async createCalendarEvent(input: CreateCalendarEventRequest): Promise<CalendarEvent> {
    const data = await requestJSON<CalendarEvent>("/api/v1/calendar/events", {
      method: "POST",
      body: JSON.stringify(input),
    });
    return normalizeEvent(data);
  },

  async getCalendarEvent(id: string, opts?: ApiRequestOptions): Promise<CalendarEvent> {
    const data = await requestJSON<CalendarEvent>(
      `/api/v1/calendar/events/${encodeURIComponent(id)}`,
      signalInit(opts),
    );
    return normalizeEvent(data);
  },

  async updateCalendarEvent(id: string, patch: UpdateCalendarEventRequest): Promise<CalendarEvent> {
    const data = await requestJSON<CalendarEvent>(
      `/api/v1/calendar/events/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        body: JSON.stringify(patch),
      },
    );
    return normalizeEvent(data);
  },

  async deleteCalendarEvent(
    id: string,
    opts?: {
      scope?: Extract<CalendarRecurrenceScope, "single" | "series">;
      recurrence_id?: string;
    },
  ): Promise<{ deleted: boolean; id: string; scope: string }> {
    const params = new URLSearchParams();
    if (opts?.scope) params.set("scope", opts.scope);
    if (opts?.recurrence_id) params.set("recurrence_id", opts.recurrence_id);
    const qs = params.toString();
    return requestJSON<{ deleted: boolean; id: string; scope: string }>(
      `/api/v1/calendar/events/${encodeURIComponent(id)}${qs ? `?${qs}` : ""}`,
      { method: "DELETE" },
    );
  },

  async freeBusy(input: FreeBusyRequest, opts?: ApiRequestOptions): Promise<FreeBusyResponse> {
    const data = await requestJSON<FreeBusyResponse>("/api/v1/calendar/freebusy", {
      method: "POST",
      body: JSON.stringify(input),
      ...signalInit(opts),
    });
    return {
      ...data,
      calendars: data.calendars ?? {},
      merged_busy: data.merged_busy ?? [],
    };
  },

  async findCalendarSlots(
    input: FindSlotsRequest,
    opts?: ApiRequestOptions,
  ): Promise<FindSlotsResponse> {
    const data = await requestJSON<FindSlotsResponse>("/api/v1/calendar/find-slots", {
      method: "POST",
      body: JSON.stringify(input),
      ...signalInit(opts),
    });
    return {
      ...data,
      slots: data.slots ?? [],
    };
  },

  async importCalendarIcs(calendarId: string, input: ImportICSRequest): Promise<ImportICSResponse> {
    const data = await requestJSON<ImportICSResponse>(
      `/api/v1/calendar/calendars/${encodeURIComponent(calendarId)}/import-ics`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
    return {
      imported: data.imported ?? 0,
      updated: data.updated ?? 0,
      skipped: data.skipped ?? 0,
      events: (data.events ?? []).map(normalizeEvent),
      warnings: data.warnings ?? [],
    };
  },

  async exportCalendarIcsText(
    calendarId: string,
    opts?: ApiRequestOptions & { start?: string; end?: string },
  ): Promise<string> {
    const url = this.getCalendarExportIcsUrl(calendarId, opts);
    const res = await fetch(url, {
      credentials: "include",
      ...signalInit(opts),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const { message, detail, code, params, validationErrors } = extractErrorMessage(
        res.status,
        text,
      );
      throw new ApiError(res.status, message, detail, code, params, validationErrors);
    }
    return res.text();
  },
};

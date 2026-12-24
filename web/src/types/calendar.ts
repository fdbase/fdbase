// --- Tier B Optional Brick: Calendar (mod-calendar / ext-calendar) ---

export type CalendarColorToken = "accent" | "info" | "success" | "warning" | "danger" | "neutral";

export type CalendarVisibility = "private" | "shared" | "public";

export type CalendarProvider = "local" | "ics" | "caldav" | "google" | "microsoft" | "feishu";

export type CalendarEventStatus = "confirmed" | "tentative" | "cancelled";

export type CalendarEventTransparency = "opaque" | "transparent";

export type CalendarTrustLevel = "internal" | "untrusted_external";

export type CalendarRecurrenceScope = "single" | "series" | "this_and_following";

export type CalendarViewMode = "month" | "week" | "day" | "agenda";

export interface CalendarAttendee {
  email: string;
  name?: string;
  status?: "needs-action" | "accepted" | "declined" | "tentative";
  role?: "chair" | "req-participant" | "opt-participant";
  is_external?: boolean;
}

export interface Calendar {
  id: string;
  org_id: string;
  space_id: string;
  space_slug: string;
  owner_id: string;
  name: string;
  description: string;
  color_token: CalendarColorToken;
  timezone: string;
  visibility: CalendarVisibility;
  provider: CalendarProvider;
  is_read_only: boolean;
  feed_url?: string;
  uri: string;
  created_at: string;
  updated_at: string;
}

export interface CalendarEvent {
  id: string;
  org_id: string;
  space_id: string;
  space_slug: string;
  calendar_id: string;
  master_event_id?: string;
  recurrence_id?: string;
  title: string;
  description: string;
  location: string;
  conference_url: string;
  is_all_day: boolean;
  is_floating: boolean;
  start_utc: string;
  end_utc: string;
  dtstart_local: string;
  dtend_local: string;
  start_date?: string;
  end_date?: string;
  start_tz: string;
  end_tz: string;
  rrule: string;
  exdates: string[];
  status: CalendarEventStatus;
  transparency: CalendarEventTransparency;
  attendees: CalendarAttendee[];
  linked_uris: string[];
  reminder_minutes: number[];
  trust_level: CalendarTrustLevel;
  ical_uid: string;
  sequence: number;
  etag: string;
  uri: string;
  created_at: string;
  updated_at: string;
}

export interface EventOccurrence {
  occurrence_id: string;
  event_id: string;
  master_event_id?: string;
  calendar_id: string;
  calendar_name: string;
  color_token: CalendarColorToken;
  space_id: string;
  space_slug: string;
  title: string;
  description: string;
  location: string;
  conference_url: string;
  is_all_day: boolean;
  is_recurring: boolean;
  recurrence_id?: string;
  start_utc: string;
  end_utc: string;
  start_local: string;
  end_local: string;
  start_date?: string;
  end_date?: string;
  start_tz: string;
  end_tz: string;
  status: CalendarEventStatus;
  transparency: CalendarEventTransparency;
  rrule: string;
  attendees: CalendarAttendee[];
  linked_uris: string[];
  reminder_minutes: number[];
  trust_level: CalendarTrustLevel;
  uri: string;
}

export interface CreateCalendarRequest {
  space_slug?: string;
  space_id?: string;
  name: string;
  description?: string;
  color_token?: CalendarColorToken;
  timezone?: string;
  visibility?: CalendarVisibility;
  provider?: CalendarProvider;
  feed_url?: string;
}

export interface UpdateCalendarRequest {
  name?: string;
  description?: string;
  color_token?: CalendarColorToken;
  timezone?: string;
  visibility?: CalendarVisibility;
}

export interface ListCalendarEventsParams {
  start: string;
  end: string;
  calendar_ids?: string[];
  space_slug?: string;
  space_id?: string;
  timezone?: string;
  q?: string;
  include_cancelled?: boolean;
}

export interface ListCalendarEventsResponse {
  items: EventOccurrence[];
  window_start: string;
  window_end: string;
  timezone: string;
}

export interface CreateCalendarEventRequest {
  calendar_id: string;
  title: string;
  description?: string;
  location?: string;
  conference_url?: string;
  is_all_day?: boolean;
  start: string;
  end: string;
  start_tz?: string;
  end_tz?: string;
  is_floating?: boolean;
  rrule?: string;
  exdates?: string[];
  status?: CalendarEventStatus;
  transparency?: CalendarEventTransparency;
  attendees?: CalendarAttendee[];
  linked_uris?: string[];
  reminder_minutes?: number[];
  idempotency_key?: string;
}

export interface UpdateCalendarEventRequest {
  scope?: CalendarRecurrenceScope;
  recurrence_id?: string;
  title?: string;
  description?: string;
  location?: string;
  conference_url?: string;
  is_all_day?: boolean;
  start?: string;
  end?: string;
  start_tz?: string;
  end_tz?: string;
  is_floating?: boolean;
  rrule?: string;
  exdates?: string[];
  status?: CalendarEventStatus;
  transparency?: CalendarEventTransparency;
  attendees?: CalendarAttendee[];
  linked_uris?: string[];
  reminder_minutes?: number[];
}

export interface FreeBusyInterval {
  start_utc: string;
  end_utc: string;
}

export interface FreeBusyRequest {
  calendar_ids: string[];
  start: string;
  end: string;
  timezone?: string;
}

export interface FreeBusyResponse {
  start: string;
  end: string;
  timezone: string;
  calendars: Record<string, FreeBusyInterval[]>;
  merged_busy: FreeBusyInterval[];
}

export interface FindSlotsRequest {
  calendar_ids: string[];
  start: string;
  end: string;
  duration_minutes: number;
  timezone?: string;
  workday_start?: string;
  workday_end?: string;
  weekdays_only?: boolean;
  max_results?: number;
}

export interface CalendarSlotSuggestion {
  start_utc: string;
  end_utc: string;
  start_local: string;
  end_local: string;
  timezone: string;
  weekday: string;
}

export interface FindSlotsResponse {
  timezone: string;
  duration_minutes: number;
  slots: CalendarSlotSuggestion[];
}

export interface ImportICSRequest {
  ics_content: string;
  trust_level?: CalendarTrustLevel;
}

export interface ImportICSResponse {
  imported: number;
  updated: number;
  skipped: number;
  events: CalendarEvent[];
  warnings: string[];
}

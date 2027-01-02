/**
 * Core Calendar DTO types aligned 1:1 with `/api/v1/calendar/*` OpenAPI 3.1 contract.
 */

export type CalendarEventStatus = "confirmed" | "tentative" | "cancelled";
export type CalendarEventTransparency = "opaque" | "transparent";
export type CalendarSourceKind =
  | "native"
  | "ics_subscription"
  | "caldav"
  | "eventkit_local"
  | "mcp_external"
  | "table_projection";
export type CalendarSyncStatus =
  | "idle"
  | "syncing"
  | "ok"
  | "error"
  | "paused"
  | "reauth_required";

export interface CalendarSummary {
  id: string;
  org_id: string;
  space_id: string;
  name: string;
  description: string;
  color: string;
  timezone: string;
  is_default: boolean;
  source_kind?: CalendarSourceKind;
  read_only?: boolean;
  is_visible?: boolean;
  sync_status?: CalendarSyncStatus;
  sync_interval_secs?: number;
  sync_url?: string | null;
  last_synced_at?: string | null;
  last_sync_error?: string | null;
  created_by?: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreateCalendarRequest {
  space_id: string;
  name: string;
  description?: string;
  color?: string;
  timezone?: string;
}

export interface UpdateCalendarRequest {
  name?: string;
  description?: string;
  color?: string;
  timezone?: string;
  is_visible?: boolean;
  sync_interval_secs?: number;
}

export interface CreateIcsSubscriptionRequest {
  space_id: string;
  name: string;
  description?: string;
  color?: string;
  timezone?: string;
  sync_url: string;
  fallback_urls?: string[];
  sync_interval_secs?: number;
}

export interface TriggerCalendarSyncResponse {
  calendar_id: string;
  sync_status: CalendarSyncStatus;
  queued: boolean;
  run_after: string;
}

export interface CalendarEventSummary {
  id: string;
  calendar_id: string;
  org_id: string;
  space_id: string;
  title: string;
  description: string;
  location: string;
  starts_at: string;
  ends_at: string;
  all_day: boolean;
  timezone: string;
  rrule?: string | null;
  status: CalendarEventStatus;
  transparency?: CalendarEventTransparency;
  exdates?: string[];
  attendees: string[];
  linked_uris: string[];
  external_uid?: string | null;
  recurrence_id?: string | null;
  remote_etag?: string | null;
  sync_origin?: string | null;
  created_by?: string | null;
  created_at: string;
  updated_at: string;
}

export interface CalendarEventOccurrence {
  event_id: string;
  calendar_id: string;
  space_id: string;
  title: string;
  location: string;
  starts_at: string;
  ends_at: string;
  all_day: boolean;
  status: CalendarEventStatus;
  transparency?: CalendarEventTransparency;
  is_recurring: boolean;
  rrule?: string | null;
}

export interface CreateCalendarEventRequest {
  calendar_id: string;
  title: string;
  description?: string;
  location?: string;
  starts_at: string;
  ends_at: string;
  all_day?: boolean;
  timezone?: string;
  rrule?: string;
  status?: CalendarEventStatus;
  transparency?: CalendarEventTransparency;
  exdates?: string[];
  attendees?: string[];
  linked_uris?: string[];
}

export interface UpdateCalendarEventRequest {
  calendar_id?: string;
  title?: string;
  description?: string;
  location?: string;
  starts_at?: string;
  ends_at?: string;
  all_day?: boolean;
  timezone?: string;
  rrule?: string | null;
  status?: CalendarEventStatus;
  transparency?: CalendarEventTransparency;
  exdates?: string[];
  attendees?: string[];
  linked_uris?: string[];
}

export interface CalendarConflict {
  event_a: CalendarEventOccurrence;
  event_b: CalendarEventOccurrence;
  overlap_start: string;
  overlap_end: string;
}

export interface FreeBusyResponse {
  space_id: string;
  range_start: string;
  range_end: string;
  occurrences: CalendarEventOccurrence[];
  conflicts: CalendarConflict[];
  truncated?: boolean;
}

export interface CalendarFreeSlot {
  starts_at: string;
  ends_at: string;
}

export interface FindFreeSlotsResponse {
  space_id: string;
  timezone: string;
  duration_minutes: number;
  slots: CalendarFreeSlot[];
}

export interface ImportIcsRequest {
  calendar_id: string;
  ics_content: string;
}

export interface ImportIcsResponse {
  imported_count: number;
  updated_count: number;
  events: CalendarEventSummary[];
}

export type CalendarDensityGranularity = "day" | "hour";

export interface CalendarDensityBucket {
  date: string;
  hour?: number | null;
  event_count: number;
  busy_minutes: number;
}

export interface CalendarDensityResponse {
  space_id: string;
  timezone: string;
  granularity: CalendarDensityGranularity;
  range_start: string;
  range_end: string;
  total_occurrences: number;
  active_days: number;
  buckets: CalendarDensityBucket[];
  truncated?: boolean;
}

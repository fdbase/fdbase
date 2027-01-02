/**
 * Zero-IPC macOS EventKit synchronization controller for NSH.
 *
 * Bridges `fdbase-nshm` native EventKit APIs and `calendar_external_changed` events to
 * `POST /api/v1/calendar/external/push` with debounce folding and single-flight safety.
 */
import { apiClient } from "./api";
import type { NativeBridge } from "./native";
import { nativeBridge } from "./native";
import type { EdgeEventEnvelope } from "./types";

export type EventKitAuthStatus = "not_determined" | "restricted" | "denied" | "authorized" | "write_only" | "unsupported";
export interface EventKitStatusResponse { status: EventKitAuthStatus; supported: boolean; platform: string; authorized: boolean; }
export interface EventKitRequestAccessResponse { granted: boolean; status: EventKitAuthStatus; error?: string | null; }
export interface EventKitCalendarInfo { calendarIdentifier: string; title: string; colorHex?: string | null; sourceTitle: string; allowsModify: boolean; isSubscribed: boolean; }
export interface EventKitEventInfo {
  calendarIdentifier: string; externalUid: string; recurrenceId?: string | null; title: string;
  description: string; location: string; startsAt: string; endsAt: string; allDay: boolean;
  timezone: string; status: string; transparency: string; attendees: string[]; url?: string | null; lastModifiedAt?: string | null;
}
export interface EventKitPullWindowResponse { windowStart: string; windowEnd: string; calendars: EventKitCalendarInfo[]; events: EventKitEventInfo[]; }
export interface ExternalCalendarPushEventPayload {
  external_uid: string; recurrence_id?: string | null; title: string; description?: string | null;
  location?: string | null; starts_at: string; ends_at: string; all_day: boolean; timezone?: string | null;
  status?: "confirmed" | "tentative" | "cancelled"; transparency?: "opaque" | "transparent";
  attendees: string[]; linked_uris: string[]; remote_etag?: string | null; sync_origin: "eventkit_local";
}
export interface ExternalCalendarPushCalendarPayload {
  external_calendar_id: string; name: string; description?: string | null; color?: string | null;
  timezone?: string | null; events: ExternalCalendarPushEventPayload[];
}
export interface ExternalCalendarPushRequest {
  space_id: string; source_kind: "eventkit_local"; window_start: string; window_end: string;
  calendars: ExternalCalendarPushCalendarPayload[];
}
export interface ExternalCalendarPushCalendarResult {
  calendar: { id: string; space_id: string; name: string; color: string; timezone: string };
  external_calendar_id: string; created_calendar: boolean; upserted: number; unchanged: number; soft_deleted: number; item_errors: number;
}
export interface ExternalCalendarPushResponse {
  space_id: string; source_kind: "eventkit_local"; window_start: string; window_end: string;
  calendars: ExternalCalendarPushCalendarResult[]; total_upserted: number; total_unchanged: number;
  total_soft_deleted: number; total_item_errors: number; synced_at: string;
}
export interface EventKitSyncState {
  status: EventKitAuthStatus; supported: boolean; authorized: boolean; calendars: EventKitCalendarInfo[];
  selectedCalendarIds: string[]; syncing: boolean; requestingAccess: boolean;
  lastSyncedAt: string | null; lastResult: ExternalCalendarPushResponse | null; lastError: string | null;
}
export interface EventKitSyncControllerOptions {
  getSpaceId: () => string | null;
  initialSelectedCalendarIds?: string[]; pastDays?: number; futureDays?: number; debounceMs?: number; now?: () => Date;
  bridge?: Pick<NativeBridge, "calendarEventkitStatus" | "calendarEventkitRequestAccess" | "calendarEventkitListCalendars" | "calendarEventkitPullWindow" | "onEvent">;
  pushBatch?: (payload: ExternalCalendarPushRequest, signal?: AbortSignal) => Promise<ExternalCalendarPushResponse>;
  onSynced?: (result: ExternalCalendarPushResponse) => void; onError?: (error: Error) => void;
}
export interface EventKitSyncController {
  getState(): EventKitSyncState; subscribe(listener: (state: EventKitSyncState) => void): () => void;
  refreshStatus(): Promise<EventKitStatusResponse>; requestAccess(): Promise<EventKitRequestAccessResponse>;
  listCalendars(): Promise<EventKitCalendarInfo[]>; setSelectedCalendarIds(ids: string[]): void; toggleCalendar(calendarId: string): string[];
  syncNow(opts?: { spaceId?: string; calendarIds?: string[]; windowStart?: string; windowEnd?: string; signal?: AbortSignal }): Promise<ExternalCalendarPushResponse | null>;
  start(): () => void; stop(): void;
}

const MS_PER_DAY = 86_400_000;
export const createEventKitHeadlessDefaults = (): Pick<NativeBridge, "calendarEventkitStatus" | "calendarEventkitRequestAccess" | "calendarEventkitListCalendars" | "calendarEventkitPullWindow"> => ({
  calendarEventkitStatus: async () => ({ status: "unsupported", supported: false, platform: "headless", authorized: false }),
  calendarEventkitRequestAccess: async () => ({ granted: false, status: "unsupported", error: "EventKit unavailable in headless runtime" }),
  calendarEventkitListCalendars: async () => [],
  calendarEventkitPullWindow: async (_ids, windowStart, windowEnd) => ({ windowStart, windowEnd, calendars: [], events: [] }),
});
const isSafeUrl = (u: string | null | undefined): u is string =>
  Boolean(u && /^(?:https?:|fdb:|mailto:)/i.test(u.trim()));
const dedupeIds = (ids: string[]): string[] => [...new Set(ids.map((s) => s.trim()).filter(Boolean))];
export function buildExternalCalendarPushPayload(spaceId: string, pull: EventKitPullWindowResponse, selectedCalendarIds?: string[]): ExternalCalendarPushRequest {
  const filter = selectedCalendarIds?.length ? new Set(dedupeIds(selectedCalendarIds)) : null;
  const byCal = new Map<string, ExternalCalendarPushEventPayload[]>();
  for (const ev of pull.events) {
    if (filter && !filter.has(ev.calendarIdentifier)) continue;
    const st = ev.status.trim().toLowerCase();
    const list = byCal.get(ev.calendarIdentifier) ?? [];
    list.push({
      external_uid: ev.externalUid, recurrence_id: ev.recurrenceId ?? null, title: ev.title,
      description: ev.description, location: ev.location, starts_at: ev.startsAt, ends_at: ev.endsAt,
      all_day: Boolean(ev.allDay), timezone: ev.timezone || "UTC",
      status: st === "cancelled" || st === "canceled" ? "cancelled" : st === "tentative" ? "tentative" : "confirmed",
      transparency: ev.transparency.trim().toLowerCase() === "transparent" ? "transparent" : "opaque",
      attendees: Array.isArray(ev.attendees) ? ev.attendees : [],
      linked_uris: isSafeUrl(ev.url) ? [ev.url.trim()] : [],
      remote_etag: ev.lastModifiedAt ?? null, sync_origin: "eventkit_local",
    });
    byCal.set(ev.calendarIdentifier, list);
  }
  return {
    space_id: spaceId, source_kind: "eventkit_local", window_start: pull.windowStart, window_end: pull.windowEnd,
    calendars: pull.calendars.filter((c) => !filter || filter.has(c.calendarIdentifier)).map((c) => ({
      external_calendar_id: c.calendarIdentifier, name: c.title,
      description: c.sourceTitle ? `macOS · ${c.sourceTitle}` : null,
      color: c.colorHex ?? null, timezone: null, events: byCal.get(c.calendarIdentifier) ?? [],
    })),
  };
}
export const pushEventKitBatch = (payload: ExternalCalendarPushRequest, signal?: AbortSignal): Promise<ExternalCalendarPushResponse> =>
  apiClient.post<ExternalCalendarPushResponse>("/api/v1/calendar/external/push", payload, signal);
export const computeEventKitSyncWindow = (now: Date = new Date(), pastDays = 30, futureDays = 180) => ({
  windowStart: new Date(now.getTime() - Math.max(1, Math.floor(pastDays)) * MS_PER_DAY).toISOString(),
  windowEnd: new Date(now.getTime() + Math.max(1, Math.floor(futureDays)) * MS_PER_DAY).toISOString(),
});

/** Creates a debounced, single-flight macOS EventKit synchronization controller. */
export function createEventKitSyncController(opts: EventKitSyncControllerOptions): EventKitSyncController {
  const bridge = opts.bridge ?? nativeBridge;
  const pushBatch = opts.pushBatch ?? pushEventKitBatch;
  const getNow = opts.now ?? (() => new Date());
  const pastDays = opts.pastDays ?? 30;
  const futureDays = opts.futureDays ?? 180;
  const debounceMs = Math.max(50, opts.debounceMs ?? 1500);
  const listeners = new Set<(s: EventKitSyncState) => void>();
  let state: EventKitSyncState = {
    status: "not_determined", supported: false, authorized: false, calendars: [],
    selectedCalendarIds: dedupeIds(opts.initialSelectedCalendarIds ?? []),
    syncing: false, requestingAccess: false, lastSyncedAt: null, lastResult: null, lastError: null,
  };
  let unsubNative: (() => void) | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let inFlight: Promise<ExternalCalendarPushResponse | null> | null = null;
  let rerunPending = false;

  const snap = (): EventKitSyncState => ({ ...state, calendars: [...state.calendars], selectedCalendarIds: [...state.selectedCalendarIds] });
  const patch = (p: Partial<EventKitSyncState>) => {
    state = { ...state, ...p };
    const next = snap();
    for (const fn of listeners) { try { fn(next); } catch { /* isolate listener error */ } }
  };
  const asErr = (e: unknown) => (e instanceof Error ? e : new Error(String(e)));

  const refreshStatus = async () => {
    try {
      const res = await bridge.calendarEventkitStatus();
      patch({ status: res.status, supported: Boolean(res.supported), authorized: Boolean(res.authorized || res.status === "authorized"), lastError: null });
      return res;
    } catch (err) {
      const e = asErr(err); patch({ status: "unsupported", supported: false, authorized: false, lastError: e.message }); throw e;
    }
  };
  const listCalendars = async () => {
    const list = await bridge.calendarEventkitListCalendars();
    patch({ calendars: Array.isArray(list) ? list : [], lastError: null });
    return state.calendars;
  };
  const requestAccess = async () => {
    patch({ requestingAccess: true, lastError: null });
    try {
      const res = await bridge.calendarEventkitRequestAccess();
      const authorized = Boolean(res.granted && res.status === "authorized");
      patch({ status: res.status, supported: res.status !== "unsupported", authorized, requestingAccess: false, lastError: res.error ?? null });
      if (authorized) await listCalendars();
      return res;
    } catch (err) { const e = asErr(err); patch({ requestingAccess: false, lastError: e.message }); throw e; }
  };
  const setSelectedCalendarIds = (ids: string[]) => patch({ selectedCalendarIds: dedupeIds(ids) });
  const toggleCalendar = (calendarId: string) => {
    const id = calendarId.trim();
    if (!id) return [...state.selectedCalendarIds];
    const next = state.selectedCalendarIds.includes(id) ? state.selectedCalendarIds.filter((x) => x !== id) : [...state.selectedCalendarIds, id];
    patch({ selectedCalendarIds: next });
    return [...next];
  };
  const scheduleDebounced = () => {
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (state.authorized && state.selectedCalendarIds.length > 0 && opts.getSpaceId()) void syncNow().catch(() => { /* reported via state.lastError */ });
    }, debounceMs);
  };
  const syncNow: EventKitSyncController["syncNow"] = async (ov) => {
    if (inFlight) { rerunPending = true; return inFlight; }
    const spaceId = (ov?.spaceId ?? opts.getSpaceId() ?? "").trim();
    const targetIds = dedupeIds(ov?.calendarIds ?? state.selectedCalendarIds);
    if (!spaceId || targetIds.length === 0) return null;
    const run = (async () => {
      patch({ syncing: true, lastError: null });
      try {
        const win = ov?.windowStart && ov?.windowEnd ? { windowStart: ov.windowStart, windowEnd: ov.windowEnd } : computeEventKitSyncWindow(getNow(), pastDays, futureDays);
        const pull = await bridge.calendarEventkitPullWindow(targetIds, win.windowStart, win.windowEnd);
        const result = await pushBatch(buildExternalCalendarPushPayload(spaceId, pull, targetIds), ov?.signal);
        patch({ syncing: false, lastSyncedAt: result.synced_at, lastResult: result, lastError: null });
        opts.onSynced?.(result);
        return result;
      } catch (err) { const e = asErr(err); patch({ syncing: false, lastError: e.message }); opts.onError?.(e); throw e; }
    })();
    inFlight = run;
    try { return await run; } finally { inFlight = null; if (rerunPending) { rerunPending = false; scheduleDebounced(); } }
  };
  const stop = () => {
    if (debounceTimer !== null) { clearTimeout(debounceTimer); debounceTimer = null; }
    if (unsubNative) { const fn = unsubNative; unsubNative = null; fn(); }
  };
  const start = () => {
    if (!unsubNative) unsubNative = bridge.onEvent((ev: EdgeEventEnvelope) => { if (ev.event_type === "calendar_external_changed") scheduleDebounced(); });
    return stop;
  };
  return {
    getState: snap,
    subscribe: (fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    refreshStatus, requestAccess, listCalendars, setSelectedCalendarIds, toggleCalendar, syncNow, start, stop,
  };
}

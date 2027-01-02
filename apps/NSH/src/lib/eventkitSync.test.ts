/**
 * Unit tests for `eventkitSync.ts`: payload mapping, cross-device `external_uid` /
 * `recurrence_id` preservation, authorization flow, and debounced `calendar_external_changed`
 * synchronization.
 */
import { describe, expect, test } from "nsh/test";
import {
  buildExternalCalendarPushPayload,
  createEventKitSyncController,
  type EventKitCalendarInfo,
  type EventKitPullWindowResponse,
  type ExternalCalendarPushRequest,
  type ExternalCalendarPushResponse,
} from "./eventkitSync";
import type { EdgeEventEnvelope } from "./types";

function makeSamplePull(): EventKitPullWindowResponse {
  return {
    windowStart: "2026-06-01T00:00:00Z",
    windowEnd: "2026-07-01T00:00:00Z",
    calendars: [
      {
        calendarIdentifier: "cal-work",
        title: "Work",
        colorHex: "#2563eb",
        sourceTitle: "iCloud",
        allowsModify: true,
        isSubscribed: false,
      },
      {
        calendarIdentifier: "cal-home",
        title: "Home",
        colorHex: "#10b981",
        sourceTitle: "On My Mac",
        allowsModify: true,
        isSubscribed: false,
      },
    ],
    events: [
      {
        calendarIdentifier: "cal-work",
        externalUid: "ext-standup-001",
        recurrenceId: "2026-06-03T09:00:00Z",
        title: "Daily Standup",
        description: "Engineering sync",
        location: "Zoom",
        startsAt: "2026-06-03T09:00:00Z",
        endsAt: "2026-06-03T09:30:00Z",
        allDay: false,
        timezone: "Asia/Shanghai",
        status: "confirmed",
        transparency: "opaque",
        attendees: ["alice@example.com"],
        url: "https://meet.example.com/standup",
        lastModifiedAt: "2026-06-01T08:00:00Z",
      },
      {
        calendarIdentifier: "cal-home",
        externalUid: "ext-home-002",
        recurrenceId: null,
        title: "Dentist",
        description: "",
        location: "",
        startsAt: "2026-06-04T14:00:00Z",
        endsAt: "2026-06-04T15:00:00Z",
        allDay: false,
        timezone: "Asia/Shanghai",
        status: "tentative",
        transparency: "transparent",
        attendees: [],
        url: "javascript:alert(1)",
        lastModifiedAt: null,
      },
    ],
  };
}

describe("eventkitSync", () => {
  test("buildExternalCalendarPushPayload maps selected calendars, recurrence_id, and filters unsafe URLs", () => {
    const pull = makeSamplePull();
    const payload = buildExternalCalendarPushPayload("space-1", pull, ["cal-work"]);
    expect(payload.space_id).toBe("space-1");
    expect(payload.source_kind).toBe("eventkit_local");
    expect(payload.calendars.length).toBe(1);
    expect(payload.calendars[0]?.external_calendar_id).toBe("cal-work");
    expect(payload.calendars[0]?.description).toBe("macOS · iCloud");
    expect(payload.calendars[0]?.events.length).toBe(1);
    expect(payload.calendars[0]?.events[0]?.external_uid).toBe("ext-standup-001");
    expect(payload.calendars[0]?.events[0]?.recurrence_id).toBe("2026-06-03T09:00:00Z");
    expect(payload.calendars[0]?.events[0]?.linked_uris).toEqual([
      "https://meet.example.com/standup",
    ]);

    const allPayload = buildExternalCalendarPushPayload("space-1", pull);
    expect(allPayload.calendars.length).toBe(2);
    expect(allPayload.calendars[1]?.events[0]?.linked_uris).toEqual([]);
    expect(allPayload.calendars[1]?.events[0]?.transparency).toBe("transparent");
  });

  test("controller requests access, enumerates calendars, toggles selection, and syncs on debounced calendar_external_changed", async () => {
    const listeners = new Set<(ev: EdgeEventEnvelope) => void>();
    const pushedPayloads: ExternalCalendarPushRequest[] = [];
    let unsubscribed = false;

    const calendars: EventKitCalendarInfo[] = makeSamplePull().calendars;
    const ctrl = createEventKitSyncController({
      getSpaceId: () => "space-ek",
      debounceMs: 50,
      now: () => new Date("2026-06-15T00:00:00Z"),
      bridge: {
        calendarEventkitStatus: async () => ({
          status: "not_determined",
          supported: true,
          platform: "macos",
          authorized: false,
        }),
        calendarEventkitRequestAccess: async () => ({
          granted: true,
          status: "authorized",
          error: null,
        }),
        calendarEventkitListCalendars: async () => calendars,
        calendarEventkitPullWindow: async () => makeSamplePull(),
        onEvent: (fn) => {
          listeners.add(fn);
          return () => {
            unsubscribed = true;
            listeners.delete(fn);
          };
        },
      },
      pushBatch: async (payload): Promise<ExternalCalendarPushResponse> => {
        pushedPayloads.push(payload);
        return {
          space_id: payload.space_id,
          source_kind: "eventkit_local",
          window_start: payload.window_start,
          window_end: payload.window_end,
          calendars: [],
          total_upserted: payload.calendars.reduce((n, c) => n + c.events.length, 0),
          total_unchanged: 0,
          total_soft_deleted: 0,
          total_item_errors: 0,
          synced_at: "2026-06-15T00:00:01Z",
        };
      },
    });

    await ctrl.refreshStatus();
    expect(ctrl.getState().supported).toBe(true);
    expect(ctrl.getState().authorized).toBe(false);

    const access = await ctrl.requestAccess();
    expect(access.granted).toBe(true);
    expect(ctrl.getState().authorized).toBe(true);
    expect(ctrl.getState().calendars.length).toBe(2);

    ctrl.toggleCalendar("cal-work");
    expect(ctrl.getState().selectedCalendarIds).toEqual(["cal-work"]);

    const stop = ctrl.start();
    // Burst of 3 rapid EventKit notifications should coalesce into 1 push.
    for (let i = 0; i < 3; i++) {
      for (const fn of listeners) {
        fn({
          seq: i + 1,
          event_type: "calendar_external_changed",
          ts_ms: Date.now(),
          payload: { source: "eventkit" },
        });
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(pushedPayloads.length).toBe(1);
    expect(pushedPayloads[0]?.calendars.map((c) => c.external_calendar_id)).toEqual(["cal-work"]);
    expect(ctrl.getState().lastSyncedAt).toBe("2026-06-15T00:00:01Z");

    stop();
    expect(unsubscribed).toBe(true);
  });
});

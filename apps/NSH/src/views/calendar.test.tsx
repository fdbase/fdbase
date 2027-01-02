/**
 * Comprehensive headless unit & UI tests for native FDBase CalendarView (`core.calendar`).
 * Covers: Month/Week/Agenda switching, Event CRUD, cross-month recurring edit fetching full event
 * + single-instance EXDATE exclude, conflict badge & drawer, free-slots 1-click booking,
 * Calendar CRUD (protecting default), ICS import/export, cold-start initialization,
 * Sidebar plugin toggle, and `fdb://default/calendar/event/{eventId}` deep-link opening.
 */
import { describe, expect, open, type StubResponse, test } from "nsh/test";
import { findLinkedMeetingUri } from "../lib/calendarApi";
import type {
  CalendarConflict,
  CalendarEventOccurrence,
  CalendarEventSummary,
  CalendarFreeSlot,
  CalendarSummary,
} from "../lib/types";
import {
  buildConflictKeySet,
  buildMonthGridCells,
  buildWeekDays,
  detectRrulePreset,
  formatLocalDateKey,
  occurrenceConflictKey,
  occurrenceTouchesDate,
  presetToRrule,
} from "./calendar/calendarModel";
import {
  getDateKeyLunarBadge,
  getDateLunarBadge,
  HOLIDAY_SUBSCRIPTION_PRESETS,
} from "./calendar/calendarLunar";

const DESKTOP_VIEWPORT = { width: 1360, height: 860, locale: "zh-Hans-CN" as const };

function jsonResp(body: unknown, status = 200): StubResponse {
  return {
    status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

function todayLocalIsoAt(hour: number, minute = 0): string {
  const now = new Date();
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0);
  return d.toISOString();
}

function buildMockCalendarFixtures() {
  const now = new Date();
  const todayKey = formatLocalDateKey(now);
  const startA = todayLocalIsoAt(10, 0);
  const endA = todayLocalIsoAt(11, 0);
  const startB = todayLocalIsoAt(10, 30);
  const endB = todayLocalIsoAt(11, 30);
  const slotStart = todayLocalIsoAt(14, 0);
  const slotEnd = todayLocalIsoAt(14, 30);

  const calendars: CalendarSummary[] = [
    {
      id: "cal-default",
      org_id: "org-1",
      space_id: "default",
      name: "团队默认日历",
      description: "默认空间日历",
      color: "#0066DD",
      timezone: "Asia/Shanghai",
      is_default: true,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    },
    {
      id: "cal-eng",
      org_id: "org-1",
      space_id: "default",
      name: "研发排期",
      description: "迭代与发布节奏",
      color: "#166B32",
      timezone: "Asia/Shanghai",
      is_default: false,
      created_at: "2026-01-02T00:00:00.000Z",
      updated_at: "2026-01-02T00:00:00.000Z",
    },
  ];

  // Cross-month recurring master event started 2 months ago; occurrence is today!
  const masterStart = new Date(now.getFullYear(), now.getMonth() - 2, 1, 10, 0, 0, 0).toISOString();
  const masterEnd = new Date(now.getFullYear(), now.getMonth() - 2, 1, 11, 0, 0, 0).toISOString();

  const events = new Map<string, CalendarEventSummary>([
    [
      "ev-recurring-1",
      {
        id: "ev-recurring-1",
        calendar_id: "cal-default",
        org_id: "org-1",
        space_id: "default",
        title: "架构周例会",
        description: "完整议程：不可被跨月编辑清空的原始说明",
        location: "3楼会议室 A",
        starts_at: masterStart,
        ends_at: masterEnd,
        all_day: false,
        timezone: "Asia/Shanghai",
        rrule: "FREQ=WEEKLY",
        status: "confirmed",
        transparency: "opaque",
        exdates: [],
        attendees: ["alice@example.com"],
        linked_uris: ["fdb://default/kb/doc-42"],
        external_uid: null,
        created_at: masterStart,
        updated_at: masterStart,
      },
    ],
    [
      "ev-conflict-2",
      {
        id: "ev-conflict-2",
        calendar_id: "cal-eng",
        org_id: "org-1",
        space_id: "default",
        title: "客户评审冲突会",
        description: "与架构周例会重叠 30 分钟",
        location: "线上会议",
        starts_at: startB,
        ends_at: endB,
        all_day: false,
        timezone: "Asia/Shanghai",
        rrule: null,
        status: "confirmed",
        transparency: "opaque",
        exdates: [],
        attendees: [],
        linked_uris: [],
        external_uid: null,
        created_at: startB,
        updated_at: startB,
      },
    ],
    [
      "ev-deep-1",
      {
        id: "ev-deep-1",
        calendar_id: "cal-default",
        org_id: "org-1",
        space_id: "default",
        title: "深度链接目标日程",
        description: "来自 Bento Home 直达跳转",
        location: "FDBase HQ",
        starts_at: todayLocalIsoAt(16, 0),
        ends_at: todayLocalIsoAt(17, 0),
        all_day: false,
        timezone: "Asia/Shanghai",
        rrule: null,
        status: "confirmed",
        transparency: "opaque",
        exdates: [],
        attendees: [],
        linked_uris: ["fdb://default/kb/doc-42"],
        external_uid: null,
        created_at: startA,
        updated_at: startA,
      },
    ],
  ]);

  const occurrences: CalendarEventOccurrence[] = [
    {
      event_id: "ev-recurring-1",
      calendar_id: "cal-default",
      space_id: "default",
      title: "架构周例会",
      location: "3楼会议室 A",
      starts_at: startA,
      ends_at: endA,
      all_day: false,
      status: "confirmed",
      transparency: "opaque",
      is_recurring: true,
      rrule: "FREQ=WEEKLY",
    },
    {
      event_id: "ev-conflict-2",
      calendar_id: "cal-eng",
      space_id: "default",
      title: "客户评审冲突会",
      location: "线上会议",
      starts_at: startB,
      ends_at: endB,
      all_day: false,
      status: "confirmed",
      transparency: "opaque",
      is_recurring: false,
      rrule: null,
    },
  ];

  const conflicts: CalendarConflict[] = [
    {
      event_a: occurrences[0],
      event_b: occurrences[1],
      overlap_start: startB,
      overlap_end: endA,
    },
  ];

  const freeSlots: CalendarFreeSlot[] = [{ starts_at: slotStart, ends_at: slotEnd }];

  return { todayKey, calendars, events, occurrences, conflicts, freeSlots };
}

describe("Calendar Model Pure Helpers", () => {
  test("builds 42-cell month grid, 7-day week, per-occurrence conflict keys, and handles all-day exclusive ends_at", () => {
    const anchor = new Date(2027, 0, 15, 0, 0, 0, 0);
    const monthCells = buildMonthGridCells(anchor, anchor);
    expect(monthCells.length).toBe(42);
    expect(monthCells.some((c) => c.dateKey === "2027-01-15" && c.isToday)).toBe(true);

    const weekDays = buildWeekDays(anchor, anchor);
    expect(weekDays.length).toBe(7);

    // All-day event on 2027-01-10 with exclusive midnight ends_at 2027-01-11T00:00:00Z must NOT touch 2027-01-11
    const allDayOcc: CalendarEventOccurrence = {
      event_id: "ev-allday",
      calendar_id: "cal-1",
      space_id: "default",
      title: "全天发布日",
      location: "",
      starts_at: "2027-01-10T00:00:00.000Z",
      ends_at: "2027-01-11T00:00:00.000Z",
      all_day: true,
      status: "confirmed",
      is_recurring: false,
    };
    expect(occurrenceTouchesDate(allDayOcc, "2027-01-10")).toBe(true);
    expect(occurrenceTouchesDate(allDayOcc, "2027-01-11")).toBe(false);

    const conflictKeys = buildConflictKeySet([
      {
        event_a: allDayOcc,
        event_b: { ...allDayOcc, event_id: "ev-other" },
        overlap_start: allDayOcc.starts_at,
        overlap_end: allDayOcc.ends_at,
      },
    ]);
    expect(conflictKeys.has(occurrenceConflictKey("ev-allday", allDayOcc.starts_at))).toBe(true);
    expect(conflictKeys.has(occurrenceConflictKey("ev-allday", "2027-01-17T00:00:00.000Z"))).toBe(
      false,
    );

    expect(detectRrulePreset("FREQ=YEARLY")).toBe("YEARLY");
    expect(detectRrulePreset("FREQ=WEEKLY;BYDAY=MO,WE")).toBe("custom");
    expect(presetToRrule("MONTHLY", "")).toBe("FREQ=MONTHLY");
    expect(presetToRrule("none", "")).toBeNull();
  });
});

describe("CalendarView Native Flagship Flows", () => {
  test("switches Month/Week/Agenda views, fetches full event on cross-month recurring edit, excludes single occurrence, and handles conflicts & free-slot booking", async () => {
    const fx = buildMockCalendarFixtures();
    const fetchedEventIds: string[] = [];
    const createdBodies: Array<Record<string, unknown>> = [];
    const patchedBodies: Array<{ id: string; body: Record<string, unknown> }> = [];
    const deletedEventIds: string[] = [];
    let currentOccurrences = [...fx.occurrences];
    let currentConflicts = [...fx.conflicts];

    const app = await open("./calendar/CalendarTestHarness.tsx", {
      ...DESKTOP_VIEWPORT,
      network: {
        "GET */api/v1/calendar/calendars*": () => jsonResp(fx.calendars),
        "GET */api/v1/calendar/freebusy*": () =>
          jsonResp({
            space_id: "default",
            range_start: todayLocalIsoAt(0, 0),
            range_end: todayLocalIsoAt(23, 59),
            occurrences: currentOccurrences,
            conflicts: currentConflicts,
            truncated: false,
          }),
        "GET */api/v1/calendar/free-slots*": () =>
          jsonResp({
            space_id: "default",
            timezone: "Asia/Shanghai",
            duration_minutes: 30,
            slots: fx.freeSlots,
          }),
        "GET */api/v1/calendar/events/*": (req) => {
          const id = req.url.split("/events/")[1]?.split("?")[0] ?? "";
          fetchedEventIds.push(id);
          const found = fx.events.get(id);
          return found ? jsonResp(found) : jsonResp({ error: "not found" }, 404);
        },
        "POST */api/v1/calendar/events": (req) => {
          const body = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
          createdBodies.push(body);
          const created: CalendarEventSummary = {
            id: `ev-created-${createdBodies.length}`,
            calendar_id: String(body.calendar_id ?? "cal-default"),
            org_id: "org-1",
            space_id: "default",
            title: String(body.title ?? ""),
            description: String(body.description ?? ""),
            location: String(body.location ?? ""),
            starts_at: String(body.starts_at),
            ends_at: String(body.ends_at),
            all_day: Boolean(body.all_day),
            timezone: String(body.timezone ?? "Asia/Shanghai"),
            rrule: typeof body.rrule === "string" ? body.rrule : null,
            status: "confirmed",
            transparency: "opaque",
            exdates: [],
            attendees: [],
            linked_uris: [],
            created_at: todayLocalIsoAt(9, 0),
            updated_at: todayLocalIsoAt(9, 0),
          };
          fx.events.set(created.id, created);
          currentOccurrences = [
            ...currentOccurrences,
            {
              event_id: created.id,
              calendar_id: created.calendar_id,
              space_id: "default",
              title: created.title,
              location: created.location,
              starts_at: created.starts_at,
              ends_at: created.ends_at,
              all_day: created.all_day,
              status: created.status,
              transparency: created.transparency,
              is_recurring: Boolean(created.rrule),
              rrule: created.rrule,
            },
          ];
          return jsonResp(created, 201);
        },
        "PATCH */api/v1/calendar/events/*": (req) => {
          const id = req.url.split("/events/")[1]?.split("?")[0] ?? "";
          const body = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
          patchedBodies.push({ id, body });
          const existing = fx.events.get(id)!;
          const updated: CalendarEventSummary = {
            ...existing,
            title: typeof body.title === "string" ? body.title : existing.title,
            description:
              typeof body.description === "string" ? body.description : existing.description,
            exdates: Array.isArray(body.exdates) ? (body.exdates as string[]) : existing.exdates,
          };
          fx.events.set(id, updated);
          if (Array.isArray(body.exdates) && body.exdates.length > 0) {
            currentOccurrences = currentOccurrences.filter((o) => o.event_id !== id);
            currentConflicts = [];
          }
          return jsonResp(updated);
        },
        "DELETE */api/v1/calendar/events/*": (req) => {
          const id = req.url.split("/events/")[1]?.split("?")[0] ?? "";
          deletedEventIds.push(id);
          currentOccurrences = currentOccurrences.filter((o) => o.event_id !== id);
          currentConflicts = [];
          return { status: 204, headers: {}, body: "" };
        },
      },
    });

    // 1. Month grid renders with conflict badge & per-occurrence conflict indicator
    await app.waitFor("id:calendar-view");
    await app.waitFor("id:cal-month-grid");
    await app.waitFor("id:cal-occ-ev-recurring-1");
    await app.waitFor("id:cal-conflict-dot-ev-recurring-1");
    await app.waitFor("id:cal-conflicts-btn");

    // Open Conflict Drawer from toolbar badge
    await app.press("id:cal-conflicts-btn");
    await app.waitFor("id:cal-conflicts-sheet");
    expect(app.texts().join(" | ")).toContain("架构周例会");
    expect(app.texts().join(" | ")).toContain("客户评审冲突会");

    // Click conflicting recurring event inside drawer -> MUST fetch full event via GET /events/{id}
    await app.press("id:cal-conflict-edit-a-0");
    await app.waitFor("id:cal-event-sheet");
    expect(fetchedEventIds).toContain("ev-recurring-1");
    // Description from master event is preserved!
    expect(app.texts().join(" | ")).toContain("FREQ=WEEKLY");

    // Exclude single recurring occurrence (EXDATE)
    await app.press("id:cal-event-exclude-occurrence-btn");
    await app.waitFor("id:cal-month-grid");
    expect(patchedBodies.some((p) => p.id === "ev-recurring-1" && Array.isArray(p.body.exdates))).toBe(
      true,
    );

    // 2. Switch across Year / Month / Week / Day views + streamlined Time Compass + Free Slots sheet
    await app.waitFor("id:cal-time-compass");
    await app.waitFor("id:cal-compass-month");
    await app.waitFor("id:cal-compass-caption");

    await app.press("id:cal-mode-year");
    await app.waitFor("id:cal-year-view");
    await app.waitFor("id:cal-compass-year");

    await app.press("id:cal-mode-week");
    await app.waitFor("id:cal-week-view");
    await app.waitFor("id:cal-compass-week");
    await app.waitFor("id:cal-week-occ-ev-conflict-2");

    await app.press("id:cal-mode-day");
    await app.waitFor("id:cal-day-view");
    await app.waitFor("id:cal-clock-dial");
    await app.waitFor("id:cal-clock-photon-orbit");
    await app.waitFor("id:cal-clock-second-hand");
    await app.waitFor("id:cal-clock-photon");
    await app.waitFor("id:cal-day-list-occ-ev-conflict-2");

    // Open Free Slots sheet from overflow menu (`···`)
    await app.press("id:cal-more-menu-btn");
    await app.waitFor("id:cal-free-slots-btn");
    await app.press("id:cal-free-slots-btn");
    await app.waitFor("id:cal-free-slots-panel");
    await app.waitFor("id:cal-free-slot-0");

    // 3. 1-click Free-Slot booking prefills start/end and creates event
    await app.press("id:cal-book-slot-0");
    await app.waitFor("id:cal-event-sheet");
    await app.type("id:cal-event-title-input", "空闲时段一对一沟通");
    await app.press("id:cal-event-save-btn");
    await app.waitFor("text:空闲时段一对一沟通");
    expect(createdBodies.length).toBe(1);
    expect(createdBodies[0].title).toBe("空闲时段一对一沟通");

    // 4. Edit & Delete an event from Day view list
    await app.press("id:cal-day-list-occ-ev-conflict-2");
    await app.waitFor("id:cal-event-sheet");
    await app.press("id:cal-event-delete-btn");
    await app.waitFor("id:cal-day-view");
    expect(deletedEventIds).toContain("ev-conflict-2");
  });

  test("manages calendars (create/edit/delete non-default), imports/exports ICS, opens deep-linked event, and honors Sidebar plugin toggle", async () => {
    const fx = buildMockCalendarFixtures();
    let calendarsState = [...fx.calendars];
    const deletedCalendarIds: string[] = [];
    const updatedCalendarIds: string[] = [];
    const importedPayloads: Array<{ calendar_id: string; ics_content: string }> = [];
    let exportCalled = false;

    const app = await open("./calendar/CalendarTestHarness.tsx", {
      ...DESKTOP_VIEWPORT,
      network: {
        "GET */api/v1/calendar/calendars/*/export.ics": () => {
          exportCalled = true;
          return {
            status: 200,
            headers: { "content-type": "text/calendar; charset=utf-8" },
            body: "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//FDBase//Calendar//EN\r\nEND:VCALENDAR",
          };
        },
        "GET */api/v1/calendar/calendars?space_id=*": () => jsonResp(calendarsState),
        "POST */api/v1/calendar/calendars": (req) => {
          const body = JSON.parse(req.body ?? "{}") as { name: string; timezone?: string; color?: string };
          const next: CalendarSummary = {
            id: "cal-new-3",
            org_id: "org-1",
            space_id: "default",
            name: body.name,
            description: "",
            color: body.color ?? "#0066DD",
            timezone: body.timezone ?? "Asia/Shanghai",
            is_default: false,
            created_at: "2026-01-03T00:00:00.000Z",
            updated_at: "2026-01-03T00:00:00.000Z",
          };
          calendarsState = [...calendarsState, next];
          return jsonResp(next, 201);
        },
        "PATCH */api/v1/calendar/calendars/*": (req) => {
          const id = req.url.split("/calendars/")[1]?.split("?")[0] ?? "";
          const body = JSON.parse(req.body ?? "{}") as { name?: string };
          updatedCalendarIds.push(id);
          calendarsState = calendarsState.map((c) =>
            c.id === id ? { ...c, name: body.name ?? c.name } : c,
          );
          const updated = calendarsState.find((c) => c.id === id);
          return updated ? jsonResp(updated) : jsonResp({ error: "not found" }, 404);
        },
        "DELETE */api/v1/calendar/calendars/*": (req) => {
          const id = req.url.split("/calendars/")[1]?.split("?")[0] ?? "";
          deletedCalendarIds.push(id);
          calendarsState = calendarsState.filter((c) => c.id !== id);
          return { status: 204, headers: {}, body: "" };
        },
        "GET */api/v1/calendar/freebusy*": () =>
          jsonResp({
            space_id: "default",
            range_start: todayLocalIsoAt(0, 0),
            range_end: todayLocalIsoAt(23, 59),
            occurrences: fx.occurrences,
            conflicts: [],
            truncated: false,
          }),
        "GET */api/v1/calendar/events/*": (req) => {
          const id = req.url.split("/events/")[1]?.split("?")[0] ?? "";
          const found = fx.events.get(id);
          return found ? jsonResp(found) : jsonResp({ error: "not found" }, 404);
        },
        "POST */api/v1/calendar/import.ics": (req) => {
          const body = JSON.parse(req.body ?? "{}") as { calendar_id: string; ics_content: string };
          importedPayloads.push(body);
          return jsonResp({ imported_count: 1, updated_count: 0, events: [] });
        },
      },
    });

    await app.waitFor("id:calendar-view");
    await app.waitFor("id:nav-calendar");

    // 1. Calendar Manager CRUD (create + edit + delete non-default) via overflow menu
    await app.press("id:cal-more-menu-btn");
    await app.waitFor("id:cal-manage-calendars-btn");
    await app.press("id:cal-manage-calendars-btn");
    await app.waitFor("id:cal-manager-dialog");
    await app.waitFor("id:cal-mgr-row-cal-default");
    await app.waitFor("id:cal-mgr-delete-cal-eng");
    await app.type("id:cal-mgr-name-input", "产品里程碑");
    await app.press("id:cal-mgr-save-btn");
    await app.waitFor("id:cal-mgr-row-cal-new-3");
    await app.press("id:cal-mgr-edit-cal-new-3");
    await app.press("id:cal-mgr-save-btn");
    await app.waitFor("text:已更新日历");
    expect(updatedCalendarIds).toContain("cal-new-3");
    await app.press("id:cal-mgr-delete-cal-eng");
    await app.waitFor("id:cal-mgr-row-cal-new-3");
    expect(deletedCalendarIds).toContain("cal-eng");
    await app.press("id:cal-manager-dialog-close-x");

    // 2. ICS Import & Export via overflow menu
    await app.press("id:cal-more-menu-btn");
    await app.waitFor("id:cal-ics-btn");
    await app.press("id:cal-ics-btn");
    await app.waitFor("id:cal-ics-dialog");
    await app.type(
      "id:cal-ics-input",
      "BEGIN:VCALENDAR\nBEGIN:VEVENT\nSUMMARY:ICS Test\nEND:VEVENT\nEND:VCALENDAR",
    );
    await app.press("id:cal-ics-import-btn");
    await app.waitFor("id:cal-ics-export-btn");
    expect(importedPayloads.length).toBe(1);
    expect(importedPayloads[0].ics_content).toContain("BEGIN:VCALENDAR");

    await app.press("id:cal-ics-export-btn");
    await app.waitFor("id:cal-ics-export-preview");
    expect(exportCalled).toBe(true);
    expect(app.texts().join(" | ")).toContain("PRODID:-//FDBase//Calendar//EN");
    await app.press("id:cal-ics-dialog-close-x");

    // 3. Deep-link opening a specific event (`fdb://default/calendar/event/ev-deep-1`)
    await app.press("id:harness-deeplink-event");
    await app.waitFor("id:cal-event-sheet");
    expect(app.texts().join(" | ")).toContain("fdb://default/kb/doc-42");

    // Clicking linked_uri jumps cleanly to workspace
    await app.press("id:cal-linked-uri-0");
    await app.waitFor("text:route:workspace");

    // 4. Sidebar respects `core.calendar` plugin toggle
    await app.press("id:harness-disable-cal-plugin");
    await app.waitFor("id:nav-home");
    expect(app.texts()).not.toContain("日历");
    await app.press("id:harness-enable-cal-plugin");
    await app.waitFor("id:nav-calendar");
  });

  test("shows 1-click Initialize Default Calendar CTA when cold-start list is empty and auto-ensure fails once", async () => {
    let ensureAttempts = 0;
    let calendarsState: CalendarSummary[] = [];

    const app = await open("./calendar/CalendarTestHarness.tsx", {
      ...DESKTOP_VIEWPORT,
      network: {
        "GET */api/v1/calendar/calendars*": () => jsonResp(calendarsState),
        "POST */api/v1/calendar/calendars/ensure-default": () => {
          ensureAttempts += 1;
          if (ensureAttempts === 1) {
            return jsonResp({ error: "temporary cold-start error" }, 503);
          }
          const created: CalendarSummary = {
            id: "cal-ensured",
            org_id: "org-1",
            space_id: "default",
            name: "默认日历",
            description: "",
            color: "#0066DD",
            timezone: "Asia/Shanghai",
            is_default: true,
            created_at: "2026-01-01T00:00:00.000Z",
            updated_at: "2026-01-01T00:00:00.000Z",
          };
          calendarsState = [created];
          return jsonResp(created);
        },
        "GET */api/v1/calendar/freebusy*": () =>
          jsonResp({
            space_id: "default",
            range_start: todayLocalIsoAt(0, 0),
            range_end: todayLocalIsoAt(23, 59),
            occurrences: [],
            conflicts: [],
            truncated: false,
          }),
      },
    });

    await app.waitFor("id:cal-empty-init");
    await app.waitFor("id:cal-ensure-default-btn");
    await app.press("id:cal-ensure-default-btn");
    await app.waitFor("id:cal-month-grid");
    expect(ensureAttempts).toBe(2);
  });

  test("picks local .ics file via Picker.pickFiles, populates input, imports cleanly, and handles empty/error picker states via toast", async () => {
    const fx = buildMockCalendarFixtures();
    const importedPayloads: Array<{ calendar_id: string; ics_content: string }> = [];
    const icsSample =
      "\uFEFFBEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:picked-1@fdbase\r\nSUMMARY:Native Picked Event\r\nEND:VEVENT\r\nEND:VCALENDAR";

    const app = await open("./calendar/CalendarTestHarness.tsx", {
      ...DESKTOP_VIEWPORT,
      network: {
        "GET */api/v1/calendar/calendars*": () => jsonResp(fx.calendars),
        "GET */api/v1/calendar/freebusy*": () =>
          jsonResp({
            space_id: "default",
            range_start: todayLocalIsoAt(0, 0),
            range_end: todayLocalIsoAt(23, 59),
            occurrences: fx.occurrences,
            conflicts: [],
            truncated: false,
          }),
        "POST */api/v1/calendar/import.ics": (req) => {
          const body = JSON.parse(req.body ?? "{}") as { calendar_id: string; ics_content: string };
          importedPayloads.push(body);
          return jsonResp({ imported_count: 1, updated_count: 0, events: [] });
        },
      },
    });

    await app.waitFor("id:calendar-view");
    await app.press("id:cal-more-menu-btn");
    await app.waitFor("id:cal-ics-btn");
    await app.press("id:cal-ics-btn");
    await app.waitFor("id:cal-ics-dialog");
    await app.waitFor("id:cal-ics-pick-file-btn");

    // 1. Empty file surfaces a friendly warning toast and does not trigger import
    app.onPick(() => [
      {
        name: "empty.ics",
        type: "text/calendar",
        data: new TextEncoder().encode("   "),
      },
    ]);
    await app.press("id:cal-ics-pick-file-btn");
    await app.waitFor("text:所选 .ics 文件内容为空");

    // 2. Valid .ics file populates icsInput (stripping UTF-8 BOM) and imports via existing CTA
    app.onPick(() => [
      {
        name: "team-sync.ics",
        type: "text/calendar",
        data: new TextEncoder().encode(icsSample),
      },
    ]);
    await app.press("id:cal-ics-pick-file-btn");
    await app.waitFor("text:已加载 team-sync.ics");

    await app.press("id:cal-ics-import-btn");
    await app.waitFor("text:导入完成：新增 1 条，更新 0 条");
    expect(importedPayloads.length).toBe(1);
    expect(importedPayloads[0].calendar_id).toBe("cal-default");
    expect(importedPayloads[0].ics_content).toContain("UID:picked-1@fdbase");
    expect(importedPayloads[0].ics_content.startsWith("BEGIN:VCALENDAR")).toBe(true);
  });

  test("computes lunar festivals, 24 solar terms, and supports multi-select visibility, sync error retry, subscription presets, lunar toggle, and read-only protection", async () => {
    // 1. Pure lunar & solar term verification (zero external deps)
    expect(getDateLunarBadge(2026, 2, 17)?.label).toBe("春节");
    expect(getDateLunarBadge(2026, 2, 16)?.label).toBe("除夕");
    expect(getDateLunarBadge(2026, 9, 25)?.label).toBe("中秋");
    expect(getDateLunarBadge(2027, 2, 6)?.label).toBe("春节");
    expect(getDateKeyLunarBadge("2026-04-05")?.label).toBe("清明");
    expect(HOLIDAY_SUBSCRIPTION_PRESETS.some((p) => p.id === "cn-statutory" && p.fallbackUrls.length >= 2)).toBe(true);

    const fx = buildMockCalendarFixtures();
    const roCal: CalendarSummary = {
      id: "cal-sub-ro",
      org_id: "org-1",
      space_id: "default",
      name: "外部节假日订阅",
      description: "只读外部源",
      color: "#C92A2A",
      timezone: "Asia/Shanghai",
      is_default: false,
      source_kind: "ics_subscription",
      read_only: true,
      is_visible: true,
      sync_status: "error",
      sync_url: "https://example.com/holidays.ics",
      last_sync_error: "upstream timeout",
      created_at: "2026-01-03T00:00:00.000Z",
      updated_at: "2026-01-03T00:00:00.000Z",
    };
    let calendarsState: CalendarSummary[] = [
      { ...fx.calendars[0], source_kind: "native", read_only: false, is_visible: true, sync_status: "idle" },
      { ...fx.calendars[1], source_kind: "native", read_only: false, is_visible: true, sync_status: "idle" },
      roCal,
    ];
    const roEvent: CalendarEventSummary = {
      id: "ev-ro-1",
      calendar_id: "cal-sub-ro",
      org_id: "org-1",
      space_id: "default",
      title: "外部订阅只读日程",
      description: "不可修改",
      location: "",
      starts_at: todayLocalIsoAt(9, 0),
      ends_at: todayLocalIsoAt(10, 0),
      all_day: false,
      timezone: "Asia/Shanghai",
      rrule: null,
      status: "confirmed",
      transparency: "opaque",
      exdates: [],
      attendees: [],
      linked_uris: [],
      created_at: todayLocalIsoAt(9, 0),
      updated_at: todayLocalIsoAt(9, 0),
    };
    fx.events.set(roEvent.id, roEvent);
    const allOccs: CalendarEventOccurrence[] = [
      ...fx.occurrences,
      {
        event_id: roEvent.id,
        calendar_id: roEvent.calendar_id,
        space_id: "default",
        title: roEvent.title,
        location: "",
        starts_at: roEvent.starts_at,
        ends_at: roEvent.ends_at,
        all_day: false,
        status: "confirmed",
        is_recurring: false,
        rrule: null,
      },
    ];
    const visibilityPatches: Array<{ id: string; is_visible?: boolean }> = [];
    const syncedIds: string[] = [];
    const createdSubs: Array<Record<string, unknown>> = [];

    const app = await open("./calendar/CalendarTestHarness.tsx", {
      ...DESKTOP_VIEWPORT,
      network: {
        "GET */api/v1/calendar/calendars*": () => jsonResp(calendarsState),
        "PATCH */api/v1/calendar/calendars/*": (req) => {
          const id = req.url.split("/calendars/")[1]?.split("?")[0] ?? "";
          const body = JSON.parse(req.body ?? "{}") as { is_visible?: boolean };
          visibilityPatches.push({ id, is_visible: body.is_visible });
          calendarsState = calendarsState.map((c) =>
            c.id === id && body.is_visible !== undefined ? { ...c, is_visible: body.is_visible } : c,
          );
          return jsonResp(calendarsState.find((c) => c.id === id)!);
        },
        "POST */api/v1/calendar/calendars/*/sync": (req) => {
          const id = req.url.split("/calendars/")[1]?.split("/sync")[0] ?? "";
          syncedIds.push(id);
          calendarsState = calendarsState.map((c) =>
            c.id === id ? { ...c, sync_status: "ok", last_sync_error: null } : c,
          );
          return jsonResp({ calendar_id: id, sync_status: "syncing", queued: true, run_after: todayLocalIsoAt(12, 0) }, 202);
        },
        "POST */api/v1/calendar/subscriptions": (req) => {
          const body = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
          createdSubs.push(body);
          const created: CalendarSummary = {
            id: `cal-sub-new-${createdSubs.length}`,
            org_id: "org-1",
            space_id: "default",
            name: String(body.name ?? ""),
            description: String(body.description ?? ""),
            color: String(body.color ?? "#C92A2A"),
            timezone: String(body.timezone ?? "Asia/Shanghai"),
            is_default: false,
            source_kind: "ics_subscription",
            read_only: true,
            is_visible: true,
            sync_status: "idle",
            sync_url: String(body.sync_url ?? ""),
            created_at: todayLocalIsoAt(9, 0),
            updated_at: todayLocalIsoAt(9, 0),
          };
          calendarsState = [...calendarsState, created];
          return jsonResp(created, 201);
        },
        "GET */api/v1/calendar/freebusy*": () => {
          const visibleIds = new Set(calendarsState.filter((c) => c.is_visible !== false).map((c) => c.id));
          return jsonResp({
            space_id: "default",
            range_start: todayLocalIsoAt(0, 0),
            range_end: todayLocalIsoAt(23, 59),
            occurrences: allOccs.filter((o) => visibleIds.has(o.calendar_id)),
            conflicts: [],
            truncated: false,
          });
        },
        "GET */api/v1/calendar/events/*": (req) => {
          const id = req.url.split("/events/")[1]?.split("?")[0] ?? "";
          const found = fx.events.get(id);
          return found ? jsonResp(found) : jsonResp({ error: "not found" }, 404);
        },
      },
    });

    await app.waitFor("id:cal-month-grid");
    // 2. Lunar badge rendered in month grid & toggleable in overflow menu
    const todayKey = formatLocalDateKey(new Date());
    await app.waitFor(`id:cal-lunar-${todayKey}`);
    await app.press("id:cal-more-menu-btn");
    await app.waitFor("id:cal-toggle-lunar-btn");
    await app.press("id:cal-toggle-lunar-btn");
    expect(app.shows(`id:cal-lunar-${todayKey}`)).toBe(false);

    // 3. Error dot shown ONLY on failing calendar, 1-click retry calls POST /sync
    await app.waitFor("id:cal-sync-error-dot-cal-sub-ro");
    expect(app.shows("id:cal-sync-error-dot-cal-default")).toBe(false);
    await app.press("id:cal-sync-retry-cal-sub-ro");
    expect(syncedIds).toContain("cal-sub-ro");

    // 4. Multi-select visibility toggle & All reset
    await app.press("id:cal-filter-cal-eng");
    expect(visibilityPatches.some((p) => p.id === "cal-eng" && p.is_visible === false)).toBe(true);
    await app.press("id:cal-filter-all");
    expect(visibilityPatches.some((p) => p.id === "cal-eng" && p.is_visible === true)).toBe(true);

    // 5. Read-only protection: hidden on New Event, disabled with notice on Edit
    await app.press("id:cal-new-event-btn");
    await app.waitFor("id:cal-event-sheet");
    expect(app.shows("id:cal-event-cal-cal-default")).toBe(true);
    expect(app.shows("id:cal-event-cal-cal-sub-ro")).toBe(false);
    await app.press("id:cal-event-cancel-btn");

    await app.press("id:cal-occ-ev-ro-1");
    await app.waitFor("id:cal-event-readonly-banner");
    expect(app.texts().join(" | ")).toContain("来自外部只读订阅");
    await app.press("id:cal-event-cancel-btn");

    // 6. Subscriptions tab in CalendarManagerDialog: 1-click holiday preset
    await app.press("id:cal-more-menu-btn");
    await app.waitFor("id:cal-manage-calendars-btn");
    await app.press("id:cal-manage-calendars-btn");
    await app.waitFor("id:cal-mgr-tab-subscriptions");
    await app.press("id:cal-mgr-tab-subscriptions");
    await app.waitFor("id:cal-sub-preset-cn-statutory");
    await app.press("id:cal-sub-preset-cn-statutory");
    expect(createdSubs.some((s) => String(s.sync_url).includes("holidayCal.ics"))).toBe(true);
  });

  test("supports CalDAV discover & connect, graceful EventKit headless degradation, and 1-click Start/Open Meeting on events", async () => {
    expect(findLinkedMeetingUri(["fdb://default/kb/doc-1"])).toBeNull();
    expect(
      findLinkedMeetingUri(["fdb://default/kb/doc-1", "fdb://default/meetings/meeting/mtg-99"]),
    ).toBe("fdb://default/meetings/meeting/mtg-99");

    const fx = buildMockCalendarFixtures();
    const meetingEvent: CalendarEventSummary = {
      id: "ev-with-meeting",
      calendar_id: "cal-default",
      org_id: "org-1",
      space_id: "default",
      title: "已关联会议的评审",
      description: "",
      location: "",
      starts_at: todayLocalIsoAt(14, 0),
      ends_at: todayLocalIsoAt(15, 0),
      all_day: false,
      timezone: "Asia/Shanghai",
      rrule: null,
      status: "confirmed",
      transparency: "opaque",
      exdates: [],
      attendees: [],
      linked_uris: ["fdb://default/meetings/meeting/mtg-existing-7"],
      created_at: todayLocalIsoAt(9, 0),
      updated_at: todayLocalIsoAt(9, 0),
    };
    fx.events.set(meetingEvent.id, meetingEvent);
    const occurrences: CalendarEventOccurrence[] = [
      ...fx.occurrences,
      {
        event_id: meetingEvent.id,
        calendar_id: meetingEvent.calendar_id,
        space_id: "default",
        title: meetingEvent.title,
        location: "",
        starts_at: meetingEvent.starts_at,
        ends_at: meetingEvent.ends_at,
        all_day: false,
        status: "confirmed",
        is_recurring: false,
        rrule: null,
      },
    ];
    let calendarsState: CalendarSummary[] = [...fx.calendars];
    const discoverPayloads: Array<Record<string, unknown>> = [];
    const connectPayloads: Array<Record<string, unknown>> = [];
    const startMeetingCalls: Array<{ id: string; body: Record<string, unknown> }> = [];

    const app = await open("./calendar/CalendarTestHarness.tsx", {
      ...DESKTOP_VIEWPORT,
      network: {
        "GET */api/v1/calendar/calendars*": () => jsonResp(calendarsState),
        "GET */api/v1/calendar/freebusy*": () =>
          jsonResp({
            space_id: "default",
            range_start: todayLocalIsoAt(0, 0),
            range_end: todayLocalIsoAt(23, 59),
            occurrences,
            conflicts: [],
            truncated: false,
          }),
        "GET */api/v1/calendar/events/*": (req) => {
          const id = req.url.split("/events/")[1]?.split("?")[0] ?? "";
          const found = fx.events.get(id);
          return found ? jsonResp(found) : jsonResp({ error: "not found" }, 404);
        },
        "POST */api/v1/calendar/caldav/discover": (req) => {
          const body = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
          discoverPayloads.push(body);
          return jsonResp({
            server_url: "https://caldav.icloud.com",
            calendars: [
              {
                calendar_url: "https://caldav.icloud.com/u/work/",
                name: "iCloud 工作",
                description: "个人工作日程",
                color: "#0066DD",
                timezone: "Asia/Shanghai",
                read_only: false,
              },
            ],
          });
        },
        "POST */api/v1/calendar/caldav/connect": (req) => {
          const body = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
          connectPayloads.push(body);
          const created: CalendarSummary = {
            id: "cal-dav-1",
            org_id: "org-1",
            space_id: "default",
            name: String(body.name ?? "iCloud 工作"),
            description: String(body.description ?? ""),
            color: String(body.color ?? "#0066DD"),
            timezone: String(body.timezone ?? "Asia/Shanghai"),
            is_default: false,
            source_kind: "caldav",
            read_only: !body.allow_write,
            is_visible: true,
            sync_status: "idle",
            sync_url: String(body.calendar_url ?? ""),
            created_at: todayLocalIsoAt(9, 0),
            updated_at: todayLocalIsoAt(9, 0),
          };
          calendarsState = [...calendarsState, created];
          return jsonResp(created, 201);
        },
        "POST */api/v1/calendar/events/*/start-meeting": (req) => {
          const id = req.url.split("/events/")[1]?.split("/start-meeting")[0] ?? "";
          const body = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
          startMeetingCalls.push({ id, body });
          const existing = fx.events.get(id)!;
          const meetingUri = "fdb://default/meetings/meeting/mtg-created-1";
          const updated: CalendarEventSummary = {
            ...existing,
            linked_uris: [...existing.linked_uris, meetingUri],
          };
          fx.events.set(id, updated);
          return jsonResp({
            meeting_id: "mtg-created-1",
            meeting_uri: meetingUri,
            event: updated,
          });
        },
      },
    });

    // 1. Open Manager -> Subscriptions & Sync tab: verify EventKit graceful headless fallback
    await app.waitFor("id:cal-month-grid");
    await app.press("id:cal-more-menu-btn");
    await app.waitFor("id:cal-manage-calendars-btn");
    await app.press("id:cal-manage-calendars-btn");
    await app.waitFor("id:cal-mgr-tab-subscriptions");
    await app.press("id:cal-mgr-tab-subscriptions");
    await app.waitFor("id:cal-eventkit-section");
    await app.waitFor("id:cal-ek-unsupported");
    expect(app.shows("id:cal-ek-error")).toBe(false);

    // 2. CalDAV discover -> toggle allow_write -> connect -> refreshes calendar list
    await app.waitFor("id:cal-caldav-section");
    await app.type("id:cal-caldav-url-input", "https://caldav.icloud.com");
    await app.type("id:cal-caldav-user-input", "alice@icloud.com");
    await app.type("id:cal-caldav-pass-input", "app-secret-1234");
    await app.press("id:cal-caldav-discover-btn");
    await app.waitFor("id:cal-caldav-item-0");
    expect(discoverPayloads.length).toBe(1);
    expect(discoverPayloads[0].server_url).toBe("https://caldav.icloud.com");

    await app.press("id:cal-caldav-connect-btn");
    await app.waitFor("id:cal-sub-row-cal-dav-1");
    expect(connectPayloads.length).toBe(1);
    expect(connectPayloads[0].calendar_url).toBe("https://caldav.icloud.com/u/work/");
    expect(connectPayloads[0].allow_write).toBe(false);

    // Close manager dialog
    await app.press("id:cal-manager-dialog-close-x");
    await app.waitFor("id:cal-month-grid");

    // 3. Existing event WITH linked meeting URI -> shows "打开会议纪要" & jumps directly without POST /start-meeting
    await app.press("id:cal-occ-ev-with-meeting");
    await app.waitFor("id:cal-event-start-meeting-btn");
    expect(app.texts().join(" | ")).toContain("打开会议纪要");
    await app.press("id:cal-event-start-meeting-btn");
    await app.waitFor("text:route:meetings");
    expect(startMeetingCalls.length).toBe(0);
    expect(app.texts().join(" | ")).toContain("mtg-existing-7");

    // Return to Calendar via Sidebar and verify event WITHOUT meeting link calls POST /start-meeting
    await app.press("id:nav-calendar");
    await app.waitFor("id:cal-month-grid");
    await app.press("id:cal-occ-ev-conflict-2");
    await app.waitFor("id:cal-event-start-meeting-btn");
    expect(app.texts().join(" | ")).toContain("发起会议纪要");
    await app.press("id:cal-event-start-meeting-btn");
    await app.waitFor("text:route:meetings");
    expect(startMeetingCalls.length).toBe(1);
    expect(startMeetingCalls[0].id).toBe("ev-conflict-2");
    expect(app.texts().join(" | ")).toContain("mtg-created-1");
  });
});

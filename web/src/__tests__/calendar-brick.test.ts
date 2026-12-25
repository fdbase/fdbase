import assert from "node:assert/strict";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";

import { calendarApi } from "../api/calendar.ts";
import {
  addDaysToDateKey,
  addMonthsToDateKey,
  buildFormIsoTimestamp,
  buildMonthMatrix,
  buildWeekDates,
  extractLocalFormParts,
  formatDateKeyInTz,
  formatViewHeading,
  getViewQueryWindow,
  groupOccurrencesByDate,
  layoutTimedEventsForDay,
  packAllDayBars,
  resolveRecurringMutationTargetId,
} from "../lib/ext-calendar-grid.ts";
import { ApiError } from "../lib/http.ts";
import { formatHumanError } from "../lib/human-error.ts";
import { en } from "../lib/locales/en.ts";
import { extraCalendarEn } from "../lib/locales/en/extra-calendar.ts";
import { zhCN, type TranslationKey } from "../lib/locales/zh-CN.ts";
import { extraCalendarZh } from "../lib/locales/zh-CN/extra-calendar.ts";
import { buildFdbUri, fdbUriToHashRoute, parseFdbUri, parseHashRoute } from "../lib/navigation.ts";
import { registerBuiltinShellPlugins } from "../shell/builtin-plugins.ts";
import { ShellPluginRegistry } from "../shell/plugin-registry.ts";
import type { SpaceSummary } from "../types.ts";
import type { Calendar, EventOccurrence } from "../types/calendar.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function makeOccurrence(overrides: Partial<EventOccurrence> = {}): EventOccurrence {
  return {
    occurrence_id: overrides.occurrence_id ?? "occ-1",
    event_id: overrides.event_id ?? "evt-1",
    calendar_id: overrides.calendar_id ?? "cal-1",
    calendar_name: overrides.calendar_name ?? "Team",
    color_token: overrides.color_token ?? "accent",
    space_id: overrides.space_id ?? "sp-1",
    space_slug: overrides.space_slug ?? "sales",
    title: overrides.title ?? "Weekly Sync",
    description: overrides.description ?? "",
    location: overrides.location ?? "",
    conference_url: overrides.conference_url ?? "",
    is_all_day: overrides.is_all_day ?? false,
    is_recurring: overrides.is_recurring ?? false,
    start_utc: overrides.start_utc ?? "2026-12-21T09:00:00Z",
    end_utc: overrides.end_utc ?? "2026-12-21T10:00:00Z",
    start_local: overrides.start_local ?? "2026-12-21T09:00:00",
    end_local: overrides.end_local ?? "2026-12-21T10:00:00",
    start_date: overrides.start_date,
    end_date: overrides.end_date,
    start_tz: overrides.start_tz ?? "UTC",
    end_tz: overrides.end_tz ?? "UTC",
    status: overrides.status ?? "confirmed",
    transparency: overrides.transparency ?? "opaque",
    rrule: overrides.rrule ?? "",
    attendees: overrides.attendees ?? [],
    linked_uris: overrides.linked_uris ?? [],
    reminder_minutes: overrides.reminder_minutes ?? [],
    trust_level: overrides.trust_level ?? "internal",
    uri: overrides.uri ?? "fdb://sales/ext:calendar/event/evt-1",
    ...overrides,
  };
}

describe("Headless Calendar Grid Engine (lib/ext-calendar-grid.ts)", () => {
  it("builds stable 6x7 Month matrices and 7-day Week columns", () => {
    const matrix = buildMonthMatrix("2026-12-24", "2026-12-24", 1);
    assert.equal(matrix.length, 6);
    assert.equal(matrix[0].length, 7);
    assert.equal(matrix[0][0].dateKey, "2026-11-30"); // Monday before Dec 1 (Tue)
    assert.equal(matrix[0][0].inCurrentMonth, false);
    assert.equal(matrix[0][1].dateKey, "2026-12-01");
    assert.equal(matrix[0][1].inCurrentMonth, true);

    const todayCell = matrix.flat().find((c) => c.dateKey === "2026-12-24");
    assert.equal(todayCell?.isToday, true);

    const week = buildWeekDates("2026-12-24", 1);
    assert.deepEqual(week, [
      "2026-12-21",
      "2026-12-22",
      "2026-12-23",
      "2026-12-24",
      "2026-12-25",
      "2026-12-26",
      "2026-12-27",
    ]);

    assert.equal(addMonthsToDateKey("2026-01-31", 1), "2026-02-28");
    assert.equal(addDaysToDateKey("2024-02-28", 1), "2024-02-29");
    assert.ok(formatViewHeading("week", "2026-12-24", "en-US").includes("2026"));

    const win = getViewQueryWindow("month", "2026-12-24", 1);
    assert.ok(win.start < "2026-12-01");
    assert.ok(win.end > "2026-12-31");
  });

  it("handles IANA timezone conversion accurately across offsets and DST", () => {
    // 2026-07-15 09:00 in America/New_York (EDT = UTC-4) -> 13:00Z
    const summerIso = buildFormIsoTimestamp("2026-07-15", "09:00", false, "America/New_York");
    assert.equal(summerIso, "2026-07-15T13:00:00.000Z");

    // 2026-01-15 09:00 in America/New_York (EST = UTC-5) -> 14:00Z
    const winterIso = buildFormIsoTimestamp("2026-01-15", "09:00", false, "America/New_York");
    assert.equal(winterIso, "2026-01-15T14:00:00.000Z");

    // Round-trip back into Asia/Shanghai (UTC+8)
    const shParts = extractLocalFormParts("2026-01-15T14:00:00.000Z", "Asia/Shanghai", false);
    assert.deepEqual(shParts, { date: "2026-01-15", time: "22:00" });

    assert.equal(
      formatDateKeyInTz(new Date("2026-12-24T20:00:00Z"), "Asia/Shanghai"),
      "2026-12-25",
    );
    assert.equal(buildFormIsoTimestamp("2026-12-24", "09:00", true), "2026-12-24");
  });

  it("packs multi-day and all-day bars greedily and tallies +N more overflow per column", () => {
    const week = buildWeekDates("2026-12-24", 1); // 2026-12-21 .. 2026-12-27
    const events: EventOccurrence[] = [
      makeOccurrence({
        occurrence_id: "b1",
        title: "Full Week Conf",
        is_all_day: true,
        start_date: "2026-12-21",
        end_date: "2026-12-26", // Mon..Fri (exclusive Sat)
      }),
      makeOccurrence({
        occurrence_id: "b2",
        title: "Mon-Tue Sprint",
        is_all_day: true,
        start_date: "2026-12-21",
        end_date: "2026-12-23",
      }),
      makeOccurrence({
        occurrence_id: "b3",
        title: "Wed-Thu Design",
        is_all_day: true,
        start_date: "2026-12-23",
        end_date: "2026-12-25",
      }),
      makeOccurrence({
        occurrence_id: "b4",
        title: "Mon Overflow 1",
        is_all_day: true,
        start_date: "2026-12-21",
        end_date: "2026-12-22",
      }),
      makeOccurrence({
        occurrence_id: "b5",
        title: "Mon Overflow 2",
        is_all_day: true,
        start_date: "2026-12-21",
        end_date: "2026-12-22",
      }),
    ];

    const packed = packAllDayBars(events, week, "UTC", 2);
    assert.equal(packed.laneCount, 2);

    // b2 (Mon-Tue) and b3 (Wed-Thu) share lane 1 cleanly without colliding!
    const segB2 = packed.allBars.find((b) => b.occurrence.occurrence_id === "b2");
    const segB3 = packed.allBars.find((b) => b.occurrence.occurrence_id === "b3");
    assert.equal(segB2?.lane, 1);
    assert.equal(segB3?.lane, 1);

    // On Monday (col 0), 4 events overlap with maxVisibleRows=2 -> overflowByCol[0] === 2
    assert.equal(packed.overflowByCol[0], 2);
    assert.equal(packed.overflowByCol[2], 0); // Wed only uses lanes 0 and 1
  });

  it("lays out overlapping timed events via sweep-line columns with rightward colSpan expansion", () => {
    const events: EventOccurrence[] = [
      // Cluster 1: A (09:00-12:00), B (09:30-10:30), C (10:00-11:00), D (11:00-12:00)
      makeOccurrence({
        occurrence_id: "A",
        title: "Event A",
        start_utc: "2026-12-21T09:00:00Z",
        end_utc: "2026-12-21T12:00:00Z",
      }),
      makeOccurrence({
        occurrence_id: "B",
        title: "Event B",
        start_utc: "2026-12-21T09:30:00Z",
        end_utc: "2026-12-21T10:30:00Z",
      }),
      makeOccurrence({
        occurrence_id: "C",
        title: "Event C",
        start_utc: "2026-12-21T10:00:00Z",
        end_utc: "2026-12-21T11:00:00Z",
      }),
      makeOccurrence({
        occurrence_id: "D",
        title: "Event D",
        start_utc: "2026-12-21T11:00:00Z",
        end_utc: "2026-12-21T12:00:00Z",
      }),
      // Cluster 2 (isolated): E (14:00-15:00) -> full width
      makeOccurrence({
        occurrence_id: "E",
        title: "Event E",
        start_utc: "2026-12-21T14:00:00Z",
        end_utc: "2026-12-21T15:00:00Z",
      }),
    ];

    const layout = layoutTimedEventsForDay(events, "2026-12-21", "UTC");
    const byId = new Map(layout.map((item) => [item.occurrence.occurrence_id, item]));

    assert.equal(byId.get("A")?.colCount, 3);
    assert.equal(byId.get("A")?.colIndex, 0);
    assert.equal(byId.get("B")?.colIndex, 1);
    assert.equal(byId.get("C")?.colIndex, 2);
    // D starts at 11:00 after B & C end, gets col 1 and expands rightward to span cols 1..2!
    assert.equal(byId.get("D")?.colIndex, 1);
    assert.equal(byId.get("D")?.colSpan, 2);
    // E is in its own cluster -> 100% width
    assert.equal(byId.get("E")?.colCount, 1);
    assert.equal(byId.get("E")?.widthPct, 100);
  });

  it("groups agenda occurrences chronologically with all-day events first", () => {
    const groups = groupOccurrencesByDate(
      [
        makeOccurrence({
          occurrence_id: "t1",
          title: "Afternoon Call",
          start_utc: "2026-12-22T15:00:00Z",
          end_utc: "2026-12-22T16:00:00Z",
        }),
        makeOccurrence({
          occurrence_id: "ad1",
          title: "Company Holiday",
          is_all_day: true,
          start_date: "2026-12-22",
          end_date: "2026-12-23",
        }),
      ],
      "UTC",
    );
    assert.equal(groups.length, 1);
    assert.equal(groups[0].dateKey, "2026-12-22");
    assert.equal(groups[0].occurrences[0].occurrence_id, "ad1");
    assert.equal(groups[0].occurrences[1].occurrence_id, "t1");
  });

  it("targets master_event_id for series/this_and_following mutations on overridden occurrences", () => {
    const overrideOcc = makeOccurrence({
      event_id: "evt-override-1",
      master_event_id: "evt-master-1",
      is_recurring: true,
    });
    assert.equal(resolveRecurringMutationTargetId(overrideOcc, "single"), "evt-override-1");
    assert.equal(resolveRecurringMutationTargetId(overrideOcc, undefined), "evt-override-1");
    assert.equal(resolveRecurringMutationTargetId(overrideOcc, "series"), "evt-master-1");
    assert.equal(
      resolveRecurringMutationTargetId(overrideOcc, "this_and_following"),
      "evt-master-1",
    );

    const standaloneOcc = makeOccurrence({ event_id: "evt-solo-1", is_recurring: false });
    assert.equal(resolveRecurringMutationTargetId(standaloneOcc, "series"), "evt-solo-1");
  });
});

describe("Calendar API Client & ICS Import/Export Contract (api/calendar.ts)", () => {
  it("calls all /api/v1/calendar endpoints with exact payloads and parses responses", async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ url, method, body: typeof init?.body === "string" ? init.body : undefined });

      if (url.includes("/export.ics")) {
        return new Response("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n", {
          status: 200,
          headers: { "Content-Type": "text/calendar; charset=utf-8" },
        });
      }
      if (url.includes("/import-ics")) {
        return new Response(
          JSON.stringify({ imported: 2, updated: 1, skipped: 0, events: [], warnings: [] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/freebusy")) {
        return new Response(
          JSON.stringify({
            start: "2026-12-21T09:00:00Z",
            end: "2026-12-21T10:00:00Z",
            timezone: "UTC",
            calendars: {},
            merged_busy: [{ start_utc: "2026-12-21T09:00:00Z", end_utc: "2026-12-21T09:30:00Z" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.startsWith("/api/v1/calendar/calendars") && method === "GET") {
        return new Response(
          JSON.stringify({ items: [{ id: "cal-1", name: "Team", color_token: "info" }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.startsWith("/api/v1/calendar/events") && method === "GET") {
        return new Response(
          JSON.stringify({
            items: [makeOccurrence()],
            window_start: "2026-12-20",
            window_end: "2026-12-28",
            timezone: "UTC",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (method === "DELETE") {
        return new Response(JSON.stringify({ deleted: true, id: "evt-1", scope: "series" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ id: "evt-2", title: "Demo" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const cals = await calendarApi.listCalendars({ space_slug: "sales" });
    assert.equal(cals.length, 1);
    assert.equal(cals[0].color_token, "info");

    const evts = await calendarApi.listCalendarEvents({
      start: "2026-12-20",
      end: "2026-12-28",
      calendar_ids: ["cal-1"],
      space_slug: "sales",
      timezone: "UTC",
    });
    assert.equal(evts.items.length, 1);

    const fb = await calendarApi.freeBusy({
      calendar_ids: ["cal-1"],
      start: "2026-12-21T09:00:00Z",
      end: "2026-12-21T10:00:00Z",
    });
    assert.equal(fb.merged_busy.length, 1);

    const imp = await calendarApi.importCalendarIcs("cal-1", {
      ics_content: "BEGIN:VCALENDAR\r\nEND:VCALENDAR",
      trust_level: "untrusted_external",
    });
    assert.equal(imp.imported, 2);

    const icsText = await calendarApi.exportCalendarIcsText("cal-1", {
      start: "2026-12-01",
      end: "2026-12-31",
    });
    assert.match(icsText, /BEGIN:VCALENDAR/);

    const del = await calendarApi.deleteCalendarEvent("evt-1", { scope: "series" });
    assert.equal(del.deleted, true);
    assert.ok(calls.some((c) => c.url.includes("scope=series") && c.method === "DELETE"));
  });

  it("maps calendar API failures cleanly through formatHumanError without leaking raw text", async () => {
    const tEn = (key: TranslationKey, vars?: Record<string, string | number>) => {
      let s = en[key] ?? key;
      if (vars) {
        s = s.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(vars[k] ?? ""));
      }
      return s;
    };
    const apiErr = new ApiError(403, "internal rbac check failed", "forbidden", "FORBIDDEN");
    const presented = formatHumanError(apiErr, tEn, "calendar.loadFailed");
    assert.equal(presented.message.includes("internal rbac check failed"), false);
    assert.ok(presented.technicalDetail?.includes("FORBIDDEN"));
  });
});

describe("Calendar Optional Shell Wiring & Navigation (builtin:calendar)", () => {
  it("resolves calendar and ext:calendar fdb:// URIs and hides nav cleanly when mod-calendar is disabled", () => {
    const registry = new ShellPluginRegistry();
    const dispose = registerBuiltinShellPlugins(registry, { connectNavigation: true });

    try {
      assert.equal(registry.hasPlugin("builtin:calendar"), true);

      // URI parsing & route resolution
      const built = buildFdbUri({
        spaceSlug: "sales",
        kind: "event",
        target: "evt-99",
        fragment: "occurrence=2026-12-24T09:00:00Z",
      });
      assert.equal(built, "fdb://sales/ext:calendar/event/evt-99#occurrence=2026-12-24T09:00:00Z");

      const parsed = parseFdbUri(built);
      assert.equal(parsed?.provider, "ext:calendar");
      assert.equal(parsed?.kind, "event");
      assert.equal(parsed?.target, "evt-99");
      assert.equal(parsed?.params.occurrence, "2026-12-24T09:00:00Z");

      assert.deepEqual(fdbUriToHashRoute(built), {
        nav: "calendar",
        spaceSlug: "sales",
        target: "evt-99",
        subTarget: undefined,
        query: { occurrence: "2026-12-24T09:00:00Z" },
      });

      assert.deepEqual(parseHashRoute("#/calendar/evt-99?space=sales"), {
        nav: "calendar",
        spaceSlug: "sales",
        target: "evt-99",
        query: undefined,
      });

      // Disabled / omitted in workspace profile -> completely hidden from nav, routes, commands & hub context
      registry.applyUIManifest({
        profile: "workspace",
        extensions: [{ slug: "mod-projects", enabled: true }],
        slots: [],
      });
      assert.equal(registry.getCapabilitiesSnapshot().isNavEnabled("calendar"), false);
      assert.equal(registry.getRouteEntry("calendar"), undefined);
      assert.equal(
        registry.getVisibleSlots("command.provider").some((s) => s.navKey === "calendar"),
        false,
      );
      assert.equal(
        registry.getVisibleSlots("hub.contextProvider").some((s) => s.navKey === "calendar"),
        false,
      );

      // Explicitly disabled in enterprise -> hidden
      registry.applyUIManifest({
        profile: "enterprise",
        extensions: [{ slug: "mod-calendar", enabled: false }],
        slots: [],
      });
      assert.equal(registry.getCapabilitiesSnapshot().isNavEnabled("calendar"), false);

      // Enabled -> visible across all 4 slots
      registry.applyUIManifest({
        profile: "enterprise",
        extensions: [{ slug: "mod-calendar", enabled: true }],
        slots: [],
      });
      assert.equal(registry.getCapabilitiesSnapshot().isNavEnabled("calendar"), true);
      assert.ok(registry.getRouteEntry("calendar"));
      assert.equal(
        registry.getVisibleSlots("command.provider").some((s) => s.navKey === "calendar"),
        true,
      );
      assert.equal(
        registry.getVisibleSlots("hub.contextProvider").some((s) => s.navKey === "calendar"),
        true,
      );
    } finally {
      dispose();
    }
  });

  it("maintains 100% zh-CN <-> en key parity for extra-calendar dictionary", () => {
    const zhKeys = Object.keys(extraCalendarZh).sort();
    const enKeys = Object.keys(extraCalendarEn).sort();
    assert.deepEqual(zhKeys, enKeys);
    assert.ok(zhCN["nav.calendar"].length > 0);
    assert.ok(en["nav.calendar"].length > 0);
  });
});

describe("CalendarView & Progressive Disclosure SSR Rendering", () => {
  let vite: ViteDevServer;

  before(async () => {
    vite = await createServer({
      root: WEB_ROOT,
      logLevel: "error",
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: "custom",
    });
  });

  after(async () => {
    await vite?.close();
  });

  it("renders CalendarView (Month/Week/Day/Agenda), L0/L2 form, and untrusted_external detail banner cleanly on SSR", async () => {
    const [
      { I18nProvider },
      { TonePortalProvider },
      { CalendarView },
      { CalendarEventFormDialog },
      { CalendarEventDetailDrawer },
      registryMod,
    ] = await Promise.all([
      vite.ssrLoadModule("/src/lib/i18n.tsx") as Promise<{
        I18nProvider: React.ComponentType<{ children: React.ReactNode }>;
      }>,
      vite.ssrLoadModule("/src/lib/tone-portal.tsx") as Promise<{
        TonePortalProvider: React.ComponentType<{ inline?: boolean; children?: React.ReactNode }>;
      }>,
      vite.ssrLoadModule("/src/components/CalendarView.tsx") as Promise<
        typeof import("../components/CalendarView.tsx")
      >,
      vite.ssrLoadModule("/src/components/calendar/CalendarEventFormDialog.tsx") as Promise<
        typeof import("../components/calendar/CalendarEventFormDialog.tsx")
      >,
      vite.ssrLoadModule("/src/components/calendar/CalendarEventDetailDrawer.tsx") as Promise<
        typeof import("../components/calendar/CalendarEventDetailDrawer.tsx")
      >,
      vite.ssrLoadModule("/src/shell/plugin-registry.ts") as Promise<{
        shellPluginRegistry: ShellPluginRegistry;
      }>,
    ]);

    registryMod.shellPluginRegistry.reset();
    registryMod.shellPluginRegistry.applyUIManifest({
      profile: "enterprise",
      extensions: [
        { slug: "mod-calendar", enabled: true },
        { slug: "mod-collab", enabled: true },
      ],
      slots: [],
    });

    const space: SpaceSummary = {
      id: "sp-1",
      slug: "sales",
      name: "Sales Space",
      kind: "department",
      description: "",
      mount_path: "/spaces/sales",
      created_at: "2026-01-01T00:00:00Z",
    };

    const sampleCal: Calendar = {
      id: "cal-1",
      org_id: "org-1",
      space_id: "sp-1",
      space_slug: "sales",
      owner_id: "u-1",
      name: "Team Schedule",
      description: "",
      color_token: "info",
      timezone: "UTC",
      visibility: "shared",
      provider: "local",
      is_read_only: false,
      uri: "fdb://sales/ext:calendar/calendar/cal-1",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };

    const wrap = (el: React.ReactElement) =>
      renderToStaticMarkup(
        React.createElement(
          TonePortalProvider,
          { inline: true },
          React.createElement(I18nProvider, null, el),
        ),
      );

    for (const mode of ["month", "week", "day", "agenda"] as const) {
      const html = wrap(
        React.createElement(CalendarView, {
          spaces: [space],
          selectedSpaceSlug: "sales",
          currentUserId: "u-1",
          onSelectSpace: () => {},
          initialView: mode,
        }),
      );
      assert.ok(html.length > 300, `CalendarView (${mode}) must render full SSR markup`);
      if (mode !== "agenda") {
        assert.match(
          html,
          /role="grid"/,
          `CalendarView (${mode}) must expose WAI-ARIA role="grid"`,
        );
      }
      assert.match(html, /aria-live="polite"/);
    }

    // L0/L2 Progressive Disclosure form: L2 ToneL2Disclosure rendered & collapsed by default
    const formHtml = wrap(
      React.createElement(CalendarEventFormDialog, {
        open: true,
        onClose: () => {},
        calendars: [sampleCal],
        displayTz: "UTC",
        editingOccurrence: null,
        seed: { dateKey: "2026-12-24", startTime: "09:00", endTime: "10:00" },
        onSaved: () => {},
      }),
    );
    assert.match(formHtml, /cal-event-title/);
    assert.match(formHtml, /data-slot="tone-l2-disclosure"/);
    assert.match(formHtml, /data-hci-layer="l2"/);

    // Detail drawer renders untrusted_external warning banner + clickable fdb:// linked URI
    const untrustedHtml = wrap(
      React.createElement(CalendarEventDetailDrawer, {
        occurrence: makeOccurrence({
          trust_level: "untrusted_external",
          linked_uris: ["fdb://sales/vfs/file/q4-plan.md"],
        }),
        displayTz: "UTC",
        onClose: () => {},
        onEdit: () => {},
        onDeleted: () => {},
      }),
    );
    assert.match(untrustedHtml, /calendar-untrusted-warning/);
    assert.match(untrustedHtml, /q4-plan\.md/);

    // Internal event omits untrusted_external warning banner
    const internalHtml = wrap(
      React.createElement(CalendarEventDetailDrawer, {
        occurrence: makeOccurrence({ trust_level: "internal" }),
        displayTz: "UTC",
        onClose: () => {},
        onEdit: () => {},
        onDeleted: () => {},
      }),
    );
    assert.equal(internalHtml.includes("calendar-untrusted-warning"), false);
  });
});

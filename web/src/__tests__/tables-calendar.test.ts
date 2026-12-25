import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";

import {
  buildMonthlyAgendaGroups,
  computeCalendarVisibleRange,
  isDateFieldWritable,
  isDateTimeTableField,
  mergeCalendarRangeFilters,
  projectRecordsToCalendar,
  resolveCalendarFields,
  resolveCalendarGridKeyboardAction,
} from "../components/tables/table-calendar-utils.ts";
import {
  addDays,
  addMonths,
  buildDayTimeSlots,
  buildMonthGrid,
  buildWeekDays,
  compareDateKeys,
  diffDays,
  formatDateValueForField,
  formatDayAgendaHeading,
  formatMonthHeading,
  formatShortTime,
  formatTimeZoneBadge,
  formatWeekdayHeaders,
  fromDateKey,
  getLocalTimeZone,
  getTodayDateKey,
  layoutOverlappingTimedEvents,
  makeDateKey,
  packWeekSpanningBars,
  parseDateKey,
  parseFlexibleDateInput,
  toDateKey,
  type SpanningCalendarItem,
  type TimedCalendarItem,
} from "../lib/calendar-grid.ts";
import {
  isViewConfigDirty,
  parseTableViewConfig,
  serializeTableViewConfig,
} from "../lib/tables-ux.ts";
import type { TableField, TableRecord } from "../types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");

function makeField(overrides: Partial<TableField>): TableField {
  return {
    id: overrides.id ?? `f-${overrides.field_key ?? "col"}`,
    table_id: "t-cal",
    field_key: "col",
    name: "Col",
    type: "text",
    ...overrides,
  };
}

function makeRecord(
  id: string,
  autoNumber: number,
  data: Record<string, unknown>,
  extra?: Partial<TableRecord>,
): TableRecord {
  return {
    id,
    table_id: "t-cal",
    auto_number: autoNumber,
    data,
    data_version: 1,
    created_at: "2026-04-01T00:00:00Z",
    updated_at: "2026-04-01T00:00:00Z",
    ...extra,
  };
}

describe("calendar-grid: date math, flexible parsing, month/week/day matrices", () => {
  it("handles civil date keys, arithmetic, leap years, and invalid dates without UTC drift", () => {
    assert.equal(makeDateKey(2026, 3, 15), "2026-04-15");
    assert.deepEqual(parseDateKey("2026-04-15"), { year: 2026, month: 3, day: 15 });
    assert.equal(parseDateKey("2026-02-29"), null);
    assert.deepEqual(parseDateKey("2024-02-29"), { year: 2024, month: 1, day: 29 });
    assert.equal(parseDateKey("not-a-date"), null);

    const localDate = fromDateKey("2026-04-15");
    assert.equal(toDateKey(localDate), "2026-04-15");
    assert.equal(compareDateKeys("2026-04-01", "2026-04-15"), -1);
    assert.equal(compareDateKeys("2026-04-15", "2026-04-15"), 0);
    assert.equal(compareDateKeys("2026-05-01", "2026-04-15"), 1);

    assert.equal(addDays("2026-02-28", 1), "2026-03-01");
    assert.equal(addDays("2024-02-28", 1), "2024-02-29");
    assert.equal(addDays("2026-01-01", -1), "2025-12-31");
    assert.equal(diffDays("2026-03-01", "2026-03-31"), 30);
    assert.equal(diffDays("2026-03-31", "2026-03-01"), -30);

    assert.deepEqual(addMonths(2026, 11, 1), { year: 2027, month: 0 });
    assert.deepEqual(addMonths(2026, 0, -1), { year: 2025, month: 11 });
    assert.equal(formatDateValueForField("2026-04-15", false), "2026-04-15");
    assert.equal(formatDateValueForField("2026-04-15", true, 9), "2026-04-15T09:00:00");
  });

  it("parses date-only, local datetime, RFC 3339, and Date inputs cleanly", () => {
    const d1 = parseFlexibleDateInput("2026-04-15");
    assert.equal(d1?.dateKey, "2026-04-15");
    assert.equal(d1?.hasTime, false);

    const d2 = parseFlexibleDateInput("2026/4/5");
    assert.equal(d2?.dateKey, "2026-04-05");
    assert.equal(d2?.hasTime, false);

    const d3 = parseFlexibleDateInput("2026-04-15 14:30");
    assert.equal(d3?.dateKey, "2026-04-15");
    assert.equal(d3?.hasTime, true);
    assert.equal(d3?.startMinutes, 14 * 60 + 30);

    const d4 = parseFlexibleDateInput("2026-04-15T09:15:00Z");
    assert.ok(d4 !== null);
    assert.equal(d4.hasTime, true);

    assert.equal(parseFlexibleDateInput("2026-02-30"), null);
    assert.equal(parseFlexibleDateInput("2026-04-15 25:00"), null);
    assert.equal(parseFlexibleDateInput(""), null);
    assert.equal(parseFlexibleDateInput(null), null);
    assert.equal(parseFlexibleDateInput(12345), null);
  });

  it("builds 6-week (42-cell) month grids for Monday-start and Sunday-start", () => {
    // April 2026 starts on Wednesday (2026-04-01)
    const monGrid = buildMonthGrid(2026, 3, { weekStartsOn: 1, todayKey: "2026-04-15" });
    assert.equal(monGrid.length, 6);
    assert.equal(monGrid[0]!.days.length, 7);
    assert.equal(monGrid[0]!.startKey, "2026-03-30"); // Monday before Apr 1
    assert.equal(monGrid[0]!.days[2]!.dateKey, "2026-04-01");
    assert.equal(monGrid[0]!.days[2]!.inCurrentMonth, true);
    assert.equal(monGrid[0]!.days[0]!.inCurrentMonth, false);
    assert.equal(monGrid[5]!.endKey, "2026-05-10");

    const todayCell = monGrid.flatMap((w) => w.days).find((d) => d.isToday);
    assert.equal(todayCell?.dateKey, "2026-04-15");

    const sunGrid = buildMonthGrid(2026, 3, { weekStartsOn: 0, todayKey: "2026-04-15" });
    assert.equal(sunGrid[0]!.startKey, "2026-03-29"); // Sunday before Apr 1
    assert.equal(sunGrid[0]!.days[3]!.dateKey, "2026-04-01");
    assert.equal(sunGrid[0]!.days[0]!.isWeekend, true);
    assert.equal(sunGrid[0]!.days[6]!.isWeekend, true);
  });

  it("builds week day strips, time slots, and localized/IANA timezone labels", () => {
    const monWeek = buildWeekDays("2026-04-15", { weekStartsOn: 1, todayKey: "2026-04-15" });
    assert.equal(monWeek.length, 7);
    assert.equal(monWeek[0]!.dateKey, "2026-04-13");
    assert.equal(monWeek[6]!.dateKey, "2026-04-19");

    const sunWeek = buildWeekDays("2026-04-15", { weekStartsOn: 0 });
    assert.equal(sunWeek[0]!.dateKey, "2026-04-12");
    assert.equal(sunWeek[6]!.dateKey, "2026-04-18");

    const slots = buildDayTimeSlots({
      startHour: 8,
      endHour: 12,
      stepMinutes: 30,
      locale: "zh-CN",
    });
    assert.equal(slots.length, 8);
    assert.equal(slots[0]!.label, "08:00");
    assert.equal(slots[1]!.label, "08:30");

    assert.ok(getLocalTimeZone().length > 0);
    assert.ok(
      formatTimeZoneBadge("Asia/Shanghai", new Date("2026-04-15T00:00:00Z"), "en").includes(
        "Asia/Shanghai",
      ),
    );
    assert.ok(formatMonthHeading(2026, 3, "en").includes("2026"));
    assert.ok(formatMonthHeading(2026, 3, "zh-CN").includes("2026"));
    assert.equal(formatWeekdayHeaders(1, "en", "short").length, 7);
    assert.equal(formatWeekdayHeaders(0, "zh-CN", "short").length, 7);
    assert.ok(formatDayAgendaHeading("2026-04-15", "en").length > 0);
    assert.equal(formatShortTime(9 * 60 + 5, "zh-CN"), "09:05");
  });
});

describe("calendar-grid: greedy multi-day bar packing & timed sweep-line layout", () => {
  it("packs multi-day spanning bars greedily, flags week continuations, and computes +N more overflow", () => {
    const weeks = buildMonthGrid(2026, 3, { weekStartsOn: 1 });
    // Week 1 is 2026-04-06 (Mon) .. 2026-04-12 (Sun)
    const week = weeks[1]!;
    assert.equal(week.startKey, "2026-04-06");
    assert.equal(week.endKey, "2026-04-12");

    const items: SpanningCalendarItem<string>[] = [
      { id: "cross", startKey: "2026-04-04", endKey: "2026-04-14", data: "Cross-week" },
      { id: "mon-wed", startKey: "2026-04-06", endKey: "2026-04-08", data: "Mon-Wed" },
      { id: "thu-fri", startKey: "2026-04-09", endKey: "2026-04-10", data: "Thu-Fri" },
      { id: "mon-a", startKey: "2026-04-06", endKey: "2026-04-06", data: "Mon A" },
      { id: "mon-b", startKey: "2026-04-06", endKey: "2026-04-06", data: "Mon B" },
      { id: "outside", startKey: "2026-04-20", endKey: "2026-04-21", data: "Outside" },
    ];

    const layout = packWeekSpanningBars(week, items, { maxVisibleLanes: 3 });
    assert.equal(layout.totalLanes, 4);

    // Cross-week item spans all 7 columns on lane 0 with both continuation flags
    const crossSeg = layout.visibleSegments.find((s) => s.item.id === "cross");
    assert.ok(crossSeg);
    assert.equal(crossSeg.startCol, 0);
    assert.equal(crossSeg.span, 7);
    assert.equal(crossSeg.lane, 0);
    assert.equal(crossSeg.continuesBefore, true);
    assert.equal(crossSeg.continuesAfter, true);

    // mon-wed (cols 0..2) and thu-fri (cols 3..4) pack into the same lane 1!
    const monWed = layout.visibleSegments.find((s) => s.item.id === "mon-wed");
    const thuFri = layout.visibleSegments.find((s) => s.item.id === "thu-fri");
    assert.equal(monWed?.lane, 1);
    assert.equal(thuFri?.lane, 1);

    // Monday has 4 items -> 3 visible lanes, 1 overflow item on col 0
    assert.equal(layout.overflowByDay[0], 1);
    assert.equal(layout.hiddenItemsByDay[0]!.length, 1);
    assert.equal(layout.allItemsByDay[0]!.length, 4);
    assert.equal(layout.overflowByDay[3], 0);
    assert.equal(
      layout.visibleSegments.some((s) => s.item.id === "outside"),
      false,
    );
  });

  it("lays out overlapping timed events into connected clusters with rightward expansion", () => {
    const items: TimedCalendarItem<string>[] = [
      // Cluster 1: A(09:00-11:00) overlaps B(09:30-10:00) and C(10:00-11:00),
      // while D(09:30-10:30) also overlaps A and B -> 3 columns max, C expands into col 1..2 if free?
      // Specifically: A=col0(09-11), D=col1(09:30-10:30), B=col2(09:30-10:00), C=col2(10:00-11:00)
      { id: "a", startMinutes: 9 * 60, endMinutes: 11 * 60, data: "A" },
      { id: "b", startMinutes: 9 * 60 + 30, endMinutes: 10 * 60, data: "B" },
      { id: "d", startMinutes: 9 * 60 + 30, endMinutes: 10 * 60 + 30, data: "D" },
      { id: "c", startMinutes: 10 * 60, endMinutes: 11 * 60, data: "C" },
      // Cluster 2: standalone E(14:00-15:00) -> full width
      { id: "e", startMinutes: 14 * 60, endMinutes: 15 * 60, data: "E" },
    ];

    const positioned = layoutOverlappingTimedEvents(items);
    assert.equal(positioned.length, 5);

    const byId = new Map(positioned.map((p) => [p.item.id, p]));
    const evA = byId.get("a")!;
    const evE = byId.get("e")!;

    assert.equal(evA.totalColumns, 3);
    assert.equal(evA.column, 0);
    assert.equal(evA.colSpan, 1);
    assert.equal(evE.totalColumns, 1);
    assert.equal(evE.leftPct, 0);
    assert.equal(evE.widthPct, 100);

    // Compact rightward expansion: X(08:00-10:00), Y(08:00-09:00), Z(09:00-10:00), W(08:30-09:30)
    // Even simpler: P(08:00-12:00) col0, Q(08:00-09:00) col1, R(08:00-09:00) col2, S(10:00-11:00) col1 -> S expands colSpan=2!
    const compact = layoutOverlappingTimedEvents([
      { id: "p", startMinutes: 480, endMinutes: 720, data: "P" },
      { id: "q", startMinutes: 480, endMinutes: 540, data: "Q" },
      { id: "r", startMinutes: 480, endMinutes: 540, data: "R" },
      { id: "s", startMinutes: 600, endMinutes: 660, data: "S" },
    ]);
    const evS = compact.find((x) => x.item.id === "s")!;
    assert.equal(evS.totalColumns, 3);
    assert.equal(evS.column, 1);
    assert.equal(evS.colSpan, 2);
  });
});

describe("tables-ux & table-calendar-utils: view config persistence, projection, agenda, keyboard", () => {
  const fields: TableField[] = [
    makeField({ id: "f-title", field_key: "task", name: "Task", type: "text" }),
    makeField({ id: "f-start", field_key: "start_date", name: "Start Date", type: "date" }),
    makeField({ id: "f-end", field_key: "due_date", name: "Due Date", type: "date" }),
    makeField({
      id: "f-status",
      field_key: "status",
      name: "Status",
      type: "single_select",
      options: {
        choices: [
          { value: "open", label: "Open / 进行中", color: "blue" },
          { value: "done", label: "Done / 已完成", color: "green" },
        ],
      },
    }),
  ];

  const records: TableRecord[] = [
    makeRecord("r1", 1, {
      task: "Launch Calendar",
      start_date: "2026-04-08",
      due_date: "2026-04-11",
      status: "open",
    }),
    makeRecord("r2", 2, {
      task: "Ship Review",
      start_date: "2026-04-08",
      due_date: "2026-04-08",
      status: "done",
    }),
    makeRecord("r3", 3, {
      task: "Backlog Item",
      start_date: "",
      status: "open",
    }),
  ];

  it("persists and roundtrips calendar view config in NormalizedTableViewConfig", () => {
    const raw = {
      calendar: {
        date_field: "start_date",
        end_date_field: "due_date",
        title_field: "task",
        color_field: "status",
        sub_view: "agenda",
        week_starts_on: 0,
      },
    };
    const parsed = parseTableViewConfig(raw);
    assert.deepEqual(parsed.calendar, raw.calendar);
    assert.equal(isViewConfigDirty(raw, parsed), false);
    assert.equal(
      isViewConfigDirty(raw, {
        ...parsed,
        calendar: { ...parsed.calendar, sub_view: "month" },
      }),
      true,
    );
    const serialized = serializeTableViewConfig(parsed);
    assert.deepEqual(serialized.calendar, raw.calendar);
  });

  it("auto-detects date/end-date/title/color fields and projects dated + undated records", () => {
    const resolved = resolveCalendarFields(fields, {});
    assert.equal(resolved.dateField?.field_key, "start_date");
    assert.equal(resolved.endDateField?.field_key, "due_date");
    assert.equal(resolved.titleField?.field_key, "task");
    assert.equal(resolved.colorField?.field_key, "status");
    assert.equal(isDateFieldWritable(resolved.dateField), true);
    assert.equal(isDateTimeTableField(resolved.dateField), false);

    const optOut = resolveCalendarFields(fields, {
      end_date_field: "__none__",
      color_field: "__none__",
    });
    assert.equal(optOut.endDateField, null);
    assert.equal(optOut.colorField, null);

    const projected = projectRecordsToCalendar(records, fields, resolved, "zh-CN");
    assert.equal(projected.spanningItems.length, 2);
    assert.equal(projected.undatedRecords.length, 1);
    assert.equal(projected.undatedRecords[0]!.id, "r3");

    const launch = projected.entries.find((e) => e.record.id === "r1")!;
    assert.equal(launch.isMultiDay, true);
    assert.equal(launch.startKey, "2026-04-08");
    assert.equal(launch.endKey, "2026-04-11");
    assert.equal(launch.colorLabel, "进行中");

    const agenda = buildMonthlyAgendaGroups(projected.entries, 2026, 3);
    assert.equal(agenda.length, 1);
    assert.equal(agenda[0]!.dateKey, "2026-04-08");
    assert.equal(agenda[0]!.entries.length, 2);
  });

  it("resolves WAI-ARIA calendar grid keyboard navigation including month boundaries", () => {
    assert.deepEqual(resolveCalendarGridKeyboardAction("ArrowRight", "2026-04-30", 1), {
      type: "focus",
      dateKey: "2026-05-01",
      year: 2026,
      month: 4,
    });
    assert.deepEqual(resolveCalendarGridKeyboardAction("ArrowUp", "2026-04-03", 1), {
      type: "focus",
      dateKey: "2026-03-27",
      year: 2026,
      month: 2,
    });
    // 2026-04-15 is Wednesday; Monday start -> Home=2026-04-13, End=2026-04-19
    assert.deepEqual(resolveCalendarGridKeyboardAction("Home", "2026-04-15", 1), {
      type: "focus",
      dateKey: "2026-04-13",
      year: 2026,
      month: 3,
    });
    assert.deepEqual(resolveCalendarGridKeyboardAction("End", "2026-04-15", 1), {
      type: "focus",
      dateKey: "2026-04-19",
      year: 2026,
      month: 3,
    });
    // PageDown from Jan 31 clamps cleanly to Feb 28
    assert.deepEqual(resolveCalendarGridKeyboardAction("PageDown", "2026-01-31", 1), {
      type: "focus",
      dateKey: "2026-02-28",
      year: 2026,
      month: 1,
    });
    assert.deepEqual(resolveCalendarGridKeyboardAction("t", "2026-04-15", 1), { type: "today" });
    assert.deepEqual(resolveCalendarGridKeyboardAction("a", "2026-04-15", 1), {
      type: "subview",
      mode: "agenda",
    });
  });

  it("computes server-pushdown visible date ranges for date & datetime fields and safely merges filters", () => {
    const dateField = makeField({ id: "f-d", field_key: "due_date", name: "Due", type: "date" });
    const dtField = makeField({
      id: "f-dt",
      field_key: "meeting_at",
      name: "Meeting At",
      type: "datetime",
    });

    // April 2026 Monday-start 6-week grid: 2026-03-30 .. 2026-05-10
    const dateRange = computeCalendarVisibleRange(2026, 3, 1, dateField);
    assert.deepEqual(dateRange, {
      fieldKey: "due_date",
      rangeStart: "2026-03-30",
      rangeEnd: "2026-05-10T23:59:59.999Z",
      visibleStart: "2026-03-30",
      visibleEnd: "2026-05-10",
    });

    // DateTime expands +/- 1 day to absorb UTC timezone offsets cleanly
    const dtRange = computeCalendarVisibleRange(2026, 3, 1, dtField);
    assert.deepEqual(dtRange, {
      fieldKey: "meeting_at",
      rangeStart: "2026-03-29",
      rangeEnd: "2026-05-11T23:59:59.999Z",
      visibleStart: "2026-03-30",
      visibleEnd: "2026-05-10",
    });

    assert.equal(computeCalendarVisibleRange(2026, 3, 1, null), null);

    // Filter merging: empty user filters -> pushes gte + lte with AND
    const pushedOnly = mergeCalendarRangeFilters([], "and", dateRange);
    assert.equal(pushedOnly.conjunction, "and");
    assert.deepEqual(pushedOnly.filters, [
      { field: "due_date", op: "gte", value: "2026-03-30" },
      { field: "due_date", op: "lte", value: "2026-05-10T23:59:59.999Z" },
    ]);

    // Filter merging: AND user filters -> appends gte + lte
    const mergedAnd = mergeCalendarRangeFilters(
      [{ field: "status", op: "eq", value: "open" }],
      "and",
      dateRange,
    );
    assert.equal(mergedAnd.conjunction, "and");
    assert.equal(mergedAnd.filters.length, 3);
    assert.equal(mergedAnd.filters[1]?.op, "gte");
    assert.equal(mergedAnd.filters[2]?.op, "lte");

    // Filter merging: OR user filters -> keeps OR intact without corrupting predicate logic
    const preservedOr = mergeCalendarRangeFilters(
      [{ field: "status", op: "eq", value: "open" }],
      "or",
      dateRange,
    );
    assert.equal(preservedOr.conjunction, "or");
    assert.equal(preservedOr.filters.length, 1);
  });
});

describe("TablesCalendarView SSR & Tone UI / HCI static guardrails", () => {
  let vite: ViteDevServer;

  before(async () => {
    vite = await createServer({
      root: WEB_ROOT,
      server: { middlewareMode: true, hmr: false },
      appType: "custom",
      logLevel: "error",
    });
  });

  after(async () => {
    await vite?.close();
  });

  it("renders no-date-field empty state, Month grid (42 cells + spanning bars + overflow), and Agenda view", async () => {
    const [{ I18nProvider }, { TablesCalendarView }] = await Promise.all([
      vite.ssrLoadModule("/src/lib/i18n.tsx") as Promise<typeof import("../lib/i18n.tsx")>,
      vite.ssrLoadModule("/src/components/tables/TablesCalendarView.tsx") as Promise<
        typeof import("../components/tables/TablesCalendarView.tsx")
      >,
    ]);

    const wrap = (el: React.ReactElement) =>
      renderToStaticMarkup(React.createElement(I18nProvider, null, el));

    // 1. Graceful empty state when table has no date fields
    const emptyHtml = wrap(
      React.createElement(TablesCalendarView, {
        fields: [makeField({ id: "f1", field_key: "name", name: "Name", type: "text" })],
        records: [],
        onOpenRecordDetail: () => {},
        onAddDateField: () => {},
      }),
    );
    assert.match(emptyHtml, /tables\.calendar\.noDateFieldTitle|缺少日期列|No date field/);
    assert.match(emptyHtml, /tables\.calendar\.addDateField|添加日期列|Add Date Column/);

    // 2. Month grid with spanning bars, +N more overflow, and undated button
    const todayKey = getTodayDateKey();
    const nextDayKey = addDays(todayKey, 2);
    const calFields: TableField[] = [
      makeField({ id: "f-title", field_key: "title", name: "Title", type: "text" }),
      makeField({ id: "f-start", field_key: "start_date", name: "Start", type: "date" }),
      makeField({ id: "f-end", field_key: "end_date", name: "End", type: "date" }),
      makeField({
        id: "f-color",
        field_key: "stage",
        name: "Stage",
        type: "single_select",
        options: { choices: [{ value: "active", label: "Active", color: "teal" }] },
      }),
    ];
    const calRecords: TableRecord[] = [
      makeRecord("r1", 1, {
        title: "Alpha Launch",
        start_date: todayKey,
        end_date: nextDayKey,
        stage: "active",
      }),
      makeRecord("r2", 2, { title: "Beta Check", start_date: todayKey, stage: "active" }),
      makeRecord("r3", 3, { title: "Gamma Review", start_date: todayKey, stage: "active" }),
      makeRecord("r4", 4, { title: "Delta Overflow", start_date: todayKey, stage: "active" }),
      makeRecord("r5", 5, { title: "Undated Draft", start_date: "" }),
    ];

    const monthHtml = wrap(
      React.createElement(TablesCalendarView, {
        fields: calFields,
        records: calRecords,
        onOpenRecordDetail: () => {},
        onCreateRecordOnDate: async () => {},
      }),
    );
    assert.match(monthHtml, /role="grid"/);
    const gridCells = monthHtml.match(/role="gridcell"/g) ?? [];
    assert.equal(gridCells.length, 42, "Month grid must render 42 day cells");
    assert.match(monthHtml, /Alpha Launch/);
    assert.match(monthHtml, /tables\.calendar\.moreCount|\+1 条更多|\+1 more/);
    assert.match(monthHtml, /tables\.calendar\.undatedBtn|1 条未设日期|1 undated/);

    // 3. Agenda view
    const agendaHtml = wrap(
      React.createElement(TablesCalendarView, {
        fields: calFields,
        records: calRecords,
        calendarConfig: { sub_view: "agenda" },
        onOpenRecordDetail: () => {},
        onCreateRecordOnDate: async () => {},
      }),
    );
    assert.match(agendaHtml, /Alpha Launch/);
    assert.match(agendaHtml, /Delta Overflow/);
    assert.equal(agendaHtml.includes('role="grid"'), false);

    // 4. Controlled historical month viewYear/viewMonth renders requested month without resetting to today
    const historicHtml = wrap(
      React.createElement(TablesCalendarView, {
        fields: calFields,
        records: [
          makeRecord("r-old", 99, {
            title: "Historic Milestone",
            start_date: "2024-02-14",
            stage: "active",
          }),
        ],
        viewYear: 2024,
        viewMonth: 1,
        onOpenRecordDetail: () => {},
      }),
    );
    assert.match(historicHtml, /2024/);
    assert.match(historicHtml, /Historic Milestone/);
  });

  it("enforces LOC budget, zero #hex, zero @radix-ui, zero catch-all transitions, and zero @/ aliases in pure helpers", () => {
    const files = [
      "src/lib/calendar-grid.ts",
      "src/components/tables/table-calendar-utils.ts",
      "src/components/tables/TablesCalendarView.tsx",
    ];
    const hexPattern = /#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/;
    const forbiddenTransition = ["transition", "all"].join("-");
    const transitionAll = new RegExp(`\\b${forbiddenTransition}\\b`);
    const rawErr = /\b\w+\s+instanceof\s+Error\s*\?\s*\w+\.message/;

    for (const rel of files) {
      const content = fs.readFileSync(path.join(WEB_ROOT, rel), "utf8");
      const loc = content.split("\n").length;
      assert.ok(loc <= 1050, `${rel} should stay concise (got ${loc} LOC)`);
      assert.equal(hexPattern.test(content), false, `Found #hex in ${rel}`);
      assert.equal(transitionAll.test(content), false, `Found ${forbiddenTransition} in ${rel}`);
      assert.equal(content.includes("@radix-ui/"), false, `Found @radix-ui in ${rel}`);
      assert.equal(rawErr.test(content), false, `Found raw err.message in ${rel}`);
    }

    for (const pure of [
      "src/lib/calendar-grid.ts",
      "src/components/tables/table-calendar-utils.ts",
    ]) {
      const content = fs.readFileSync(path.join(WEB_ROOT, pure), "utf8");
      assert.equal(
        content.includes('"@/') || content.includes("'@/"),
        false,
        `Pure helper ${pure} must not use @/ path aliases`,
      );
    }
  });
});

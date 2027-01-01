/**
 * Unit tests for Home Canvas primitives & formatters (ADR-0004).
 * Covers:
 * - `formatRelativeTime` & `formatCompactNumber` (zh-CN / en + invalid fallback)
 * - Chart focus summary & formatting helpers
 * - Calendar current-month detection & multi-dot density helpers
 * - Checklist progress summary & ExtraPrimitives pure helpers
 * - Export & type compatibility of all upgraded and newly added primitives
 */
import { describe, expect, test } from "nsh/test";
import { formatCompactNumber, formatRelativeTime } from "./formatters";
import {
  buildMonthGrid,
  CalendarPrimitive,
  countEventsByDate,
  filterCalendarSplitItems,
  getEventDotCount,
  isCurrentMonthView,
} from "./primitives/CalendarPrimitive";
import {
  ChartPrimitive,
  computeChartFocusSummary,
  flattenChartSeries,
  formatChartValue,
  truncateChartLabel,
} from "./primitives/ChartPrimitive";
import { ChecklistPrimitive, computeChecklistProgress } from "./primitives/ChecklistPrimitive";
import {
  isNumericColumn,
  MiniTablePrimitive,
  QuickInputPrimitive,
  resolveTimelineDotClass,
  TimelinePrimitive,
} from "./primitives/ExtraPrimitives";
import {
  WidgetPrimitiveRenderer,
  type WidgetInteractionHandlers,
  type WidgetPrimitiveRendererProps,
} from "./WidgetPrimitives";

describe("Home Formatters: formatRelativeTime & formatCompactNumber", () => {
  test("formatRelativeTime formats zh-CN and en timestamps accurately and safely falls back on invalid input", () => {
    const now = new Date(2027, 0, 15, 16, 0, 0).getTime();

    const thirtySecAgo = new Date(now - 30_000);
    expect(formatRelativeTime(thirtySecAgo, "zh-CN", now)).toBe("刚刚");
    expect(formatRelativeTime(thirtySecAgo, "en", now)).toBe("Just now");

    const fiveMinAgo = new Date(now - 5 * 60_000);
    expect(formatRelativeTime(fiveMinAgo, "zh-CN", now)).toBe("5分钟前");
    expect(formatRelativeTime(fiveMinAgo, "en", now)).toBe("5m ago");

    const twoHoursAgo = new Date(now - 2 * 3_600_000);
    expect(formatRelativeTime(twoHoursAgo, "zh-CN", now)).toBe("2小时前");
    expect(formatRelativeTime(twoHoursAgo, "en", now)).toBe("2h ago");

    const yesterdayAfternoon = new Date(2027, 0, 14, 14, 20, 0);
    expect(formatRelativeTime(yesterdayAfternoon, "zh-CN", now)).toBe("昨天 14:20");
    expect(formatRelativeTime(yesterdayAfternoon, "en", now)).toBe("Yesterday 14:20");

    const threeDaysAgo = new Date(2027, 0, 12, 9, 0, 0);
    expect(formatRelativeTime(threeDaysAgo, "zh-CN", now)).toBe("3天前");
    expect(formatRelativeTime(threeDaysAgo, "en", now)).toBe("3d ago");

    const earlierSameYear = new Date(2027, 0, 2, 10, 0, 0);
    expect(formatRelativeTime(earlierSameYear, "zh-CN", now)).toBe("1月2日");
    expect(formatRelativeTime(earlierSameYear, "en", now)).toBe("Jan 2");

    const lastYear = new Date(2026, 10, 8, 10, 0, 0);
    expect(formatRelativeTime(lastYear, "zh-CN", now)).toBe("2026-11-08");
    expect(formatRelativeTime(lastYear, "en", now)).toBe("2026-11-08");

    // Invalid strings safely fall back to original string
    expect(formatRelativeTime("not-a-date", "zh-CN", now)).toBe("not-a-date");
    expect(formatRelativeTime("", "en", now)).toBe("");
    expect(formatRelativeTime(new Date("invalid"), "en", now)).toBe("");
  });

  test("formatCompactNumber formats zh-CN 万/亿 and en K/M/B cleanly for tabular-nums", () => {
    expect(formatCompactNumber(0, "zh-CN")).toBe("0");
    expect(formatCompactNumber(42, "zh-CN")).toBe("42");
    expect(formatCompactNumber(3.25, "zh-CN")).toBe("3.25");
    expect(formatCompactNumber(12_000, "zh-CN")).toBe("1.2万");
    expect(formatCompactNumber(350_000_000, "zh-CN")).toBe("3.5亿");
    expect(formatCompactNumber(-25_000, "zh-CN")).toBe("-2.5万");

    expect(formatCompactNumber(999, "en")).toBe("999");
    expect(formatCompactNumber(1_200, "en")).toBe("1.2K");
    expect(formatCompactNumber(12_500, "en")).toBe("12.5K");
    expect(formatCompactNumber(3_500_000, "en")).toBe("3.5M");
    expect(formatCompactNumber(1_200_000_000, "en")).toBe("1.2B");
    expect(formatCompactNumber(Number.NaN, "en")).toBe("0");
  });
});

describe("ChartPrimitive Pure Helpers", () => {
  test("computeChartFocusSummary shows silent total/latest when unselected and exact value + share when focused", () => {
    const pts = flattenChartSeries([
      {
        name: "Tokens",
        data: [
          { x: "Mon", y: 12_000 },
          { x: "Tue", y: 28_000 },
          { x: "Wed", y: 60_000 },
        ],
      },
    ]);
    expect(pts.length).toBe(3);

    const barDefaultZh = computeChartFocusSummary(pts, "bar", null, "zh-CN");
    expect(barDefaultZh).toEqual({
      label: "总计",
      valueText: "10万",
      shareText: null,
      isFocused: false,
    });

    const lineDefaultEn = computeChartFocusSummary(pts, "line", null, "en");
    expect(lineDefaultEn).toEqual({
      label: "Wed",
      valueText: "60K",
      shareText: null,
      isFocused: false,
    });

    const focusedEn = computeChartFocusSummary(pts, "donut", 1, "en");
    expect(focusedEn).toEqual({
      label: "Tue",
      valueText: "28K",
      shareText: "28%",
      isFocused: true,
    });

    expect(computeChartFocusSummary([], "bar", null, "en")).toBeNull();
    expect(formatChartValue(12_500)).toBe("12.5K");
    expect(formatChartValue(12_000, "zh-CN")).toBe("1.2万");
    expect(truncateChartLabel("超长分类标题", 5)).toBe("超长分…");
  });
});

describe("CalendarPrimitive Pure Helpers", () => {
  test("isCurrentMonthView and multi-dot event density helpers behave accurately", () => {
    expect(isCurrentMonthView(2027, 0, "2027-01-15")).toBe(true);
    expect(isCurrentMonthView(2027, 1, "2027-01-15")).toBe(false);
    expect(isCurrentMonthView(2026, 0, "2027-01-15")).toBe(false);

    const counts = countEventsByDate([
      { date: "2027-01-05", title: "Standup" },
      { date: "2027-01-05", title: "Design Review" },
      { date: "2027-01-05", title: "1:1" },
      { date: "2027-01-05", title: "Release Sync" },
      { date: "2027-01-06", title: "Demo" },
    ]);
    expect(counts.get("2027-01-05")).toBe(4);
    expect(counts.get("2027-01-06")).toBe(1);
    expect(getEventDotCount(counts.get("2027-01-05") ?? 0)).toBe(3);
    expect(getEventDotCount(counts.get("2027-01-06") ?? 0)).toBe(1);
    expect(getEventDotCount(0)).toBe(0);

    const grid = buildMonthGrid(2027, 0);
    expect(grid.every((row) => row.length === 7)).toBe(true);
    expect(filterCalendarSplitItems([], [{ date: "2027-01-06", title: "Demo" }], "2027-01-06").length).toBe(1);
  });
});

describe("ChecklistPrimitive & ExtraPrimitives Helpers & Exports", () => {
  test("computeChecklistProgress, isNumericColumn, and resolveTimelineDotClass work as expected", () => {
    expect(
      computeChecklistProgress([
        { id: "1", label: "A", checked: true },
        { id: "2", label: "B", checked: false },
        { id: "3", label: "C", checked: true },
      ]),
    ).toEqual({ done: 2, total: 3, label: "2/3", allDone: false });

    expect(
      computeChecklistProgress([{ id: "1", label: "A", checked: true }]).allDone,
    ).toBe(true);

    const rows = [
      { 名称: "网关升级", 金额: "¥12,500", 占比: "42.5%", 状态: "进行中" },
      { 名称: "组件重构", 金额: "¥8,200", 占比: "57.5%", 状态: "已完成" },
    ];
    expect(isNumericColumn(rows, "金额")).toBe(true);
    expect(isNumericColumn(rows, "占比")).toBe(true);
    expect(isNumericColumn(rows, "名称")).toBe(false);
    expect(isNumericColumn(rows, "状态")).toBe(false);

    expect(resolveTimelineDotClass("warning", false)).toBe("bg-warning");
    expect(resolveTimelineDotClass("done", false)).toBe("bg-foreground");
    expect(resolveTimelineDotClass("done", true)).toBe("bg-background");
    expect(resolveTimelineDotClass("pending", false)).toContain("border");
  });

  test("all new and upgraded primitives export cleanly with compatible handler types", () => {
    expect(typeof ChartPrimitive).toBe("function");
    expect(typeof CalendarPrimitive).toBe("function");
    expect(typeof ChecklistPrimitive).toBe("function");
    expect(typeof QuickInputPrimitive).toBe("function");
    expect(typeof MiniTablePrimitive).toBe("function");
    expect(typeof TimelinePrimitive).toBe("function");
    expect(typeof WidgetPrimitiveRenderer).toBe("function");

    const handlers: WidgetInteractionHandlers = {
      onToggleChecklist: (_id, _checked, _wid) => undefined,
      onAddChecklistItem: (_label, _wid) => undefined,
      onQuickInputSubmit: (_val, _cmd, _wid) => undefined,
    };
    const sampleProps: WidgetPrimitiveRendererProps = {
      spec: {
        kind: "quick_input",
        placeholder: "Quick note",
        submit_command: "quick_capture",
      },
      widgetId: "w-quick-1",
      handlers,
    };
    expect(sampleProps.widgetId).toBe("w-quick-1");
  });
});

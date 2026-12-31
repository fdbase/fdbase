/**
 * Unit & headless UI tests for ADR-0004 Composable Bento Home Canvas.
 * Covers:
 * - Pure grid packing, move, resize (supported_sizes guard), and reorder algorithms
 * - All 12 standard Widget Primitives + locked / unavailable / inverted states
 * - HomeView offline 404 fallback, edit mode CRUD + undo, widget gallery, and AI input routing
 */
import { describe, expect, open, type StubResponse, test } from "nsh/test";
import type { CanvasWidgetItem } from "../../lib/types";
import {
  computeGridRows,
  createDefaultHomeLayout,
  findNextFreeSlot,
  getCorePluginWidgetSources,
  moveWidgetToCell,
  packGrid,
  resizeWidget,
  resolveGridColumns,
  resolveWidgetsLocally,
  shiftWidgetOrder,
  sizeToSpan,
} from "./defaults";
import { buildMonthGrid, filterCalendarSplitItems } from "./primitives/CalendarPrimitive";
import { flattenChartSeries, formatChartValue, truncateChartLabel } from "./primitives/ChartPrimitive";

function jsonResp(body: unknown, status = 200): StubResponse {
  return {
    status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

function buildOfflineCanvasNetwork(): Record<string, StubResponse> {
  return {
    "GET */api/v1/canvases*": jsonResp({ error: "not implemented" }, 404),
    "PUT */api/v1/canvases/*": jsonResp({ error: "not implemented" }, 404),
    "POST */api/v1/canvases/*": jsonResp({ error: "not implemented" }, 404),
    "GET */api/v1/kb/documents*": jsonResp([
      {
        id: "doc-1",
        space_id: "default",
        title: "桌面端架构",
        kind: "markdown",
        updated_at: "2026-04-12T10:00:00Z",
      },
    ]),
    "GET */api/v1/tables?space_id=*": jsonResp([
      {
        id: "tbl-1",
        space_id: "default",
        name: "需求看板",
        record_count: 5,
        updated_at: "2026-04-12T10:00:00Z",
      },
    ]),
    "GET */api/v1/tables/tbl-1": jsonResp({
      table: {
        id: "tbl-1",
        space_id: "default",
        name: "需求看板",
        record_count: 5,
        updated_at: "2026-04-12T10:00:00Z",
      },
      fields: [{ id: "f-1", key: "status", name: "状态", field_type: "select" }],
    }),
    "GET */api/v1/conversations*": jsonResp([
      {
        id: "conv-1",
        space_id: "default",
        title: "Bento 方案评审",
        updated_at: "2026-04-12T10:00:00Z",
      },
    ]),
    "GET */api/v1/approvals*": jsonResp([]),
  };
}

describe("Bento Grid Pure Layout Algorithms", () => {
  test("sizeToSpan clamps width to available columns and resolveGridColumns uses 4/2/1 breakpoints", () => {
    expect(resolveGridColumns(1280)).toBe(4);
    expect(resolveGridColumns(800)).toBe(2);
    expect(resolveGridColumns(480)).toBe(1);

    expect(sizeToSpan("4x2", 4)).toEqual({ w: 4, h: 2 });
    expect(sizeToSpan("4x2", 2)).toEqual({ w: 2, h: 2 });
    expect(sizeToSpan("2x1", 1)).toEqual({ w: 1, h: 1 });
  });

  test("packGrid eliminates overlaps and compacts vertically without out-of-bounds cells", () => {
    const overlapping: CanvasWidgetItem[] = [
      { id: "a", source_id: "s1", size: "2x1", x: 0, y: 0 },
      { id: "b", source_id: "s2", size: "2x1", x: 1, y: 0 },
      { id: "c", source_id: "s3", size: "1x1", x: 5, y: 3 },
    ];
    const packed = packGrid(overlapping, 4);
    expect(packed.length).toBe(3);

    const occupied = new Set<string>();
    for (const w of packed) {
      const span = sizeToSpan(w.size, 4);
      expect(w.x >= 0 && w.x + span.w <= 4).toBe(true);
      expect(w.y >= 0).toBe(true);
      for (let dy = 0; dy < span.h; dy += 1) {
        for (let dx = 0; dx < span.w; dx += 1) {
          const key = `${w.x + dx},${w.y + dy}`;
          expect(occupied.has(key)).toBe(false);
          occupied.add(key);
        }
      }
    }
    expect(computeGridRows(packed, 4)).toBeGreaterThanOrEqual(1);
  });

  test("moveWidgetToCell, resizeWidget (respecting supported_sizes), findNextFreeSlot, and shiftWidgetOrder", () => {
    const widgets: CanvasWidgetItem[] = [
      { id: "w1", source_id: "s1", size: "1x1", supported_sizes: ["1x1", "2x1"], x: 0, y: 0 },
      { id: "w2", source_id: "s2", size: "1x1", supported_sizes: ["1x1", "2x2"], x: 1, y: 0 },
    ];

    expect(findNextFreeSlot(widgets, "2x1", 4)).toEqual({ x: 2, y: 0 });

    const moved = moveWidgetToCell(widgets, "w1", 3, 0, 4);
    expect(moved.find((w) => w.id === "w1")?.x).toBe(3);

    const ignoredResize = resizeWidget(widgets, "w1", "4x2", 4);
    expect(ignoredResize.find((w) => w.id === "w1")?.size).toBe("1x1");

    const resized = resizeWidget(widgets, "w1", "2x1", 4);
    expect(resized.find((w) => w.id === "w1")?.size).toBe("2x1");

    const shifted = shiftWidgetOrder(widgets, "w2", -1, 4);
    expect(shifted[0].id).toBe("w2");
  });
});

describe("Widget Primitives & Card States", () => {
  test("renders all 12 standard primitives plus locked, unavailable, and inverted cards", async () => {
    const app = await open("./HomeTestHarness.tsx", {
      width: 1100,
      height: 900,
      locale: "zh-Hans-CN",
      network: buildOfflineCanvasNetwork(),
    });
    await app.waitFor("id:home-test-harness");
    await app.press("id:harness-mode-showcase");
    await app.waitFor("id:primitives-showcase");

    await app.waitFor("id:primitive-stat");
    await app.waitFor("id:primitive-stat-grid");
    await app.waitFor("id:primitive-countdown");
    await app.waitFor("id:primitive-progress");
    await app.waitFor("id:primitive-chart");
    await app.waitFor("id:primitive-calendar");
    await app.waitFor("id:primitive-list");
    await app.waitFor("id:primitive-checklist");
    await app.waitFor("id:primitive-actions");
    await app.waitFor("id:primitive-markdown");
    await app.waitFor("id:primitive-split");
    await app.waitFor("id:primitive-tabs");

    await app.waitFor("id:widget-locked-s-locked");
    await app.waitFor("id:widget-unavailable-s-unavail");

    await app.waitFor("id:primitive-chart-plot");
    await app.waitFor("id:primitive-chart-empty");
    await app.waitFor("id:calendar-weekdays");
    await app.waitFor("id:progress-segments");

    const texts = app.texts().join(" | ");
    expect(texts).toContain("128K");
    expect(texts).toContain("Release v1.0");
    expect(texts).toContain("70%");
    expect(texts).toContain("63%");
    expect(texts).toContain("核心网关升级");
    expect(texts).toContain("3/5");
    expect(texts).toContain("ADR-0004 Spec");
    expect(texts).toContain("Ship Bento Grid");
    expect(texts).toContain("Tab One Content");
    expect(texts).toContain("暂无图表数据");
    expect(texts).toContain("163");
    expect(texts).toContain("2027年1月");
    expect(texts).toContain("31");
    expect(texts).toContain("需要财务空间只读权限");
    expect(texts).toContain("插件已停用");

    // Compact ToneSegmented tab switching inside TabsPrimitive
    await app.press("id:primitive-tab-t2");
    await app.waitFor("text:Tab Two Content");

    // Split calendar click filters left agenda list & clicking same date restores all
    await app.press("id:split-calendar-day-2027-01-02");
    expect(app.texts().join(" | ")).toContain("客户方案评审");
    expect(app.texts().join(" | ")).not.toContain("新年规划会");
    await app.press("id:split-calendar-day-2027-01-02");
    await app.waitFor("text:新年规划会");
  });

  test("pure chart and calendar primitive helpers produce aligned 7-col grid, split filtering, and chart labels", () => {
    const grid = buildMonthGrid(2027, 0);
    expect(grid.length).toBeGreaterThanOrEqual(5);
    expect(grid.length).toBeLessThanOrEqual(6);
    for (const row of grid) {
      expect(row.length).toBe(7);
    }
    expect(grid[0][4].iso).toBe("2027-01-01");

    const allItems = [
      { id: "1", title: "新年规划会", meta: "01-01 10:00" },
      { id: "2", title: "客户方案评审", meta: "01-02 14:30" },
    ];
    const calEvents = [
      { date: "2027-01-01", title: "新年规划会", time: "10:00" },
      { date: "2027-01-02", title: "客户方案评审", time: "14:30" },
      { date: "2027-01-08", title: "架构周会", time: "16:00" },
    ];
    expect(filterCalendarSplitItems(allItems, calEvents, "2027-01-02").map((i) => i.title)).toEqual([
      "客户方案评审",
    ]);
    expect(filterCalendarSplitItems(allItems, calEvents, "2027-01-08").map((i) => i.title)).toEqual([
      "架构周会",
    ]);
    expect(filterCalendarSplitItems(allItems, calEvents, null).length).toBe(2);

    const pts = flattenChartSeries([
      {
        name: "金额",
        data: [
          { x: "需求调研", y: 19 },
          { x: "方案设计", y: 38 },
          { x: "实施交付", y: 58 },
          { x: "已验收", y: 48 },
        ],
      },
    ]);
    expect(pts.length).toBe(4);
    expect(formatChartValue(12500)).toBe("12.5K");
    expect(truncateChartLabel("超长中文分组名称", 5)).toBe("超长中…");
  });
});

describe("HomeView Composable Bento Flow", () => {
  test("gracefully falls back on 404 canvases, supports edit CRUD + gallery + AI routing", async () => {
    const app = await open("./HomeTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildOfflineCanvasNetwork(),
    });

    await app.waitFor("id:home-view");
    await app.waitFor("id:bento-grid");
    await app.waitFor("id:home-recent-doc-1");

    const initialTexts = app.texts().join(" | ");
    expect(initialTexts).toContain("桌面端架构");
    expect(initialTexts).toContain("需求看板");
    expect(initialTexts).toContain("Bento 方案评审");

    // Enter Edit mode, resize & remove a card
    await app.press("id:home-edit-layout-btn");
    await app.waitFor("id:home-done-edit-btn");
    await app.press("id:widget-edit-size-w-recent-chats-2x1");
    await app.press("id:widget-remove-w-countdown");
    await app.press("id:home-done-edit-btn");

    // Open Widget Gallery and add Workspace Stats
    await app.press("id:home-add-widget-btn");
    await app.waitFor("id:widget-gallery-sheet");
    await app.press("id:gallery-add-builtin.workspace_stats");
    await app.waitFor("text:空间指标");

    // Test AI input canvas intent ("恢复默认主页") stays on home
    await app.type("id:home-ai-input", "恢复默认主页");
    await app.press("id:home-ai-send-btn");
    await app.waitFor("text:已按指令恢复默认主页");
    expect(app.texts().join(" | ")).toContain("route:home|");

    // Test regular AI prompt navigates to Agent with initialPrompt
    await app.type("id:home-ai-input", "总结本周研发进展");
    await app.press("id:home-ai-send-btn");
    await app.waitFor("text:route:agent|prompt:总结本周研发进展");
  });
});

describe("Core Plugin Widgets (ADR-0004)", () => {
  test("exposes all 8 Core Plugin widgets and resolves them offline including wide calendar split & locked team_usage", () => {
    const sources = getCorePluginWidgetSources();
    expect(sources.length).toBe(8);
    const ids = sources.map((s) => s.source_id);
    expect(ids).toEqual([
      "core.calendar.calendar_schedule",
      "core.bots.bot_triggers",
      "core.bots.bot_team_tasks",
      "core.workflows.workflow_runs",
      "core.projects.project_progress",
      "core.meetings.recent_meetings",
      "core.memory.pinned_memories",
      "core.usage.team_usage",
    ]);

    const layout = createDefaultHomeLayout();
    expect(layout.widgets.some((w) => w.source_id === "core.calendar.calendar_schedule" && w.size === "2x1")).toBe(true);
    expect(layout.widgets.some((w) => w.source_id === "core.bots.bot_triggers")).toBe(true);
    expect(layout.widgets.some((w) => w.source_id === "core.memory.pinned_memories")).toBe(true);

    const widgets: CanvasWidgetItem[] = sources.map((s, idx) => ({
      id: `w-test-${idx}`,
      source_id: s.source_id,
      title: s.title,
      icon: s.icon,
      size: s.default_size,
      supported_sizes: s.supported_sizes,
      x: 0,
      y: idx,
    }));
    // Non-admin user gets locked status for team_usage
    const resolvedMember = resolveWidgetsLocally(widgets, {
      spaceId: "default",
      docs: [],
      tables: [],
      conversations: [],
      approvals: [],
      userRole: "member",
    });
    expect(resolvedMember["w-test-0"]?.spec?.kind).toBe("split");
    expect(resolvedMember["w-test-7"]?.status).toBe("locked");
    expect(Boolean(resolvedMember["w-test-7"]?.reason)).toBe(true);

    // Admin user gets chart for 2x1 team_usage
    const resolvedAdmin = resolveWidgetsLocally(widgets, {
      spaceId: "default",
      docs: [],
      tables: [],
      conversations: [],
      approvals: [],
      userRole: "admin",
    });
    expect(resolvedAdmin["w-test-7"]?.status).toBe("ok");
    expect(resolvedAdmin["w-test-7"]?.spec?.kind).toBe("chart");
  });

  test("renders plugin gallery with disabled plugin guard, adds core plugin widget, and shows locked team_usage", async () => {
    const network: Record<string, StubResponse> = {
      "GET */api/v1/canvases/sources*": jsonResp({
        builtins: [],
        tables: [],
        plugins: [
          {
            source_id: "core.calendar.calendar_schedule",
            plugin_id: "core.calendar",
            widget_type: "calendar_schedule",
            title: "日历与日程",
            description: "今日日程与月历视图",
            icon: "calendar",
            supported_sizes: ["1x1", "2x1", "2x2"],
            default_size: "2x1",
            enabled: true,
          },
          {
            source_id: "core.workflows.workflow_runs",
            plugin_id: "core.workflows",
            widget_type: "workflow_runs",
            title: "工作流运行",
            description: "最近自动化工作流执行记录",
            icon: "blocks",
            supported_sizes: ["1x1", "2x1"],
            default_size: "2x1",
            enabled: false,
          },
          {
            source_id: "core.usage.team_usage",
            plugin_id: "core.usage",
            widget_type: "team_usage",
            title: "团队用量",
            description: "空间 Token 与成本统计",
            icon: "bar-chart",
            supported_sizes: ["1x1", "2x1", "2x2"],
            default_size: "2x1",
            default_config: { locked: true },
            enabled: true,
          },
        ],
      }),
      ...buildOfflineCanvasNetwork(),
    };

    const app = await open("./HomeTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network,
    });

    await app.waitFor("id:home-view");
    await app.waitFor("id:widget-card-w-calendar-schedule");
    await app.waitFor("id:primitive-split");
    await app.waitFor("id:primitive-calendar");

    // Open Gallery -> Plugin tab
    await app.press("id:home-add-widget-btn");
    await app.waitFor("id:widget-gallery-sheet");
    await app.press("text:插件小组件");

    // Disabled workflow_runs shows '前往插件中心' button instead of add button
    await app.waitFor("id:gallery-open-plugins-core.workflows.workflow_runs");
    expect(app.texts().join(" | ")).toContain("未启用");

    // Enabled team_usage can be added and renders locked state for non-admin
    await app.press("id:gallery-add-core.usage.team_usage");
    await app.waitFor("text:仅空间管理员可查看团队用量与配额统计");

    // Re-open gallery and jump to Plugins Center from disabled plugin card
    await app.press("id:home-add-widget-btn");
    await app.waitFor("id:widget-gallery-sheet");
    await app.press("text:插件小组件");
    await app.press("id:gallery-open-plugins-core.workflows.workflow_runs");
    await app.waitFor("text:route:plugins|prompt:");
  });
});

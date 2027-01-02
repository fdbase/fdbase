/**
 * Unit & headless UI tests for ADR-0004 Composable Bento Home Canvas.
 * Covers:
 * - Pure grid packing, move, resize (supported_sizes guard), and reorder algorithms
 * - All 12 standard Widget Primitives + locked / unavailable / inverted states
 * - HomeView offline 404 fallback, edit mode CRUD + undo, widget gallery, and AI input routing
 */
import { describe, expect, open, type StubResponse, test } from "nsh/test";
import { activeRoute, activeRouteParams, dismissToast, visibleToasts } from "../../lib/store";
import type { CanvasWidgetItem } from "../../lib/types";
import {
  dispatchHomeWidgetUri,
  formatHomeSubtitle,
  formatSoftDateSubtitle,
} from "../HomeView";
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
import { clearHomeSwrCache } from "./useHomeCanvasController";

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

    // Resting header stays minimal: only the single dropdown menu icon (zero inline toolbar clutter)
    expect(app.count("id:home-ai-bar")).toBe(0);
    expect(app.count("id:home-actions-menu-btn")).toBe(1);
    expect(app.count("id:home-actions-popover")).toBe(0);
    expect(app.count("id:home-done-edit-btn")).toBe(0);

    // Open dropdown menu -> enter Edit mode, resize & remove a card
    await app.press("id:home-actions-menu-btn");
    await app.waitFor("id:home-actions-popover");
    await app.press("id:home-edit-layout-btn");
    await app.waitFor("id:home-done-edit-btn");
    // Entering edit mode must NOT push a "+ New page" row when only 1 canvas exists
    expect(app.count("id:home-canvas-tabs")).toBe(0);
    await app.press("id:widget-edit-size-w-recent-chats-2x1");
    await app.press("id:widget-remove-w-countdown");

    // Open Widget Gallery via the dropdown menu
    await app.press("id:home-actions-menu-btn");
    await app.waitFor("id:home-add-widget-btn");
    await app.press("id:home-add-widget-btn");
    await app.waitFor("id:widget-gallery-sheet");
    await app.press("id:gallery-add-builtin.workspace_stats");
    await app.waitFor("text:空间指标");

    // Reset default layout via dropdown menu stays on home
    await app.press("id:home-actions-menu-btn");
    await app.waitFor("id:home-reset-default-btn");
    await app.press("id:home-reset-default-btn");
    await app.waitFor("id:widget-card-w-countdown");
    await app.press("id:home-done-edit-btn");
    expect(app.count("id:home-done-edit-btn")).toBe(0);
    expect(app.texts().join(" | ")).toContain("route:home|");
  });
});

describe("Core Plugin Widgets (ADR-0004)", () => {
  test("exposes all 7 Core Plugin widgets and resolves them offline including wide calendar split & locked team_usage", () => {
    const sources = getCorePluginWidgetSources();
    expect(sources.length).toBe(7);
    const ids = sources.map((s) => s.source_id);
    expect(ids).toEqual([
      "core.calendar.calendar_schedule",
      "core.bots.bot_triggers",
      "core.bots.bot_team_tasks",
      "core.workflows.workflow_runs",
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
    expect(resolvedMember["w-test-6"]?.status).toBe("locked");
    expect(Boolean(resolvedMember["w-test-6"]?.reason)).toBe(true);

    // Admin user gets chart for 2x1 team_usage
    const resolvedAdmin = resolveWidgetsLocally(widgets, {
      spaceId: "default",
      docs: [],
      tables: [],
      conversations: [],
      approvals: [],
      userRole: "admin",
    });
    expect(resolvedAdmin["w-test-6"]?.status).toBe("ok");
    expect(resolvedAdmin["w-test-6"]?.spec?.kind).toBe("chart");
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

    // Open Gallery directly from dropdown menu -> Plugin tab
    await app.press("id:home-actions-menu-btn");
    await app.waitFor("id:home-add-widget-btn");
    await app.press("id:home-add-widget-btn");
    await app.waitFor("id:widget-gallery-sheet");
    await app.press("text:插件小组件");

    // Disabled workflow_runs shows '前往插件中心' button instead of add button
    await app.waitFor("id:gallery-open-plugins-core.workflows.workflow_runs");
    expect(app.texts().join(" | ")).toContain("未启用");

    // Enabled team_usage can be added and renders locked state for non-admin
    await app.press("id:gallery-add-core.usage.team_usage");
    await app.waitFor("text:仅空间管理员可查看团队用量与配额统计");

    // Re-open gallery via dropdown menu and jump to Plugins Center from disabled plugin card
    await app.press("id:home-actions-menu-btn");
    await app.waitFor("id:home-add-widget-btn");
    await app.press("id:home-add-widget-btn");
    await app.waitFor("id:widget-gallery-sheet");
    await app.press("text:插件小组件");
    await app.press("id:gallery-open-plugins-core.workflows.workflow_runs");
    await app.waitFor("text:route:plugins|prompt:");
  });
});

describe("HomeView Polish, Deep Links, Undo & Silent Refresh (T6/T7/T9)", () => {
  test("strips placeholder local user names into soft date subtitle while preserving real nicknames", () => {
    const sampleDate = new Date(2027, 0, 1, 9, 30, 0);
    const expectedDate = formatSoftDateSubtitle(sampleDate);
    expect(expectedDate.length).toBeGreaterThan(4);

    for (const placeholder of ["本机用户", "Local Machine", "我的本机", "This Mac", "", null, undefined]) {
      const subtitle = formatHomeSubtitle(placeholder, sampleDate);
      expect(subtitle).toBe(expectedDate);
      expect(subtitle).not.toContain("本机用户");
    }

    const personalized = formatHomeSubtitle("陈大黄", sampleDate);
    expect(personalized).toContain("陈大黄");
    expect(personalized).not.toBe(expectedDate);
  });

  test("dispatchHomeWidgetUri passes exact pageId/conversationId/tableId and shows Toast fallback for non-standalone plugin routes", () => {
    const clearAllToasts = () => {
      for (const item of visibleToasts()) dismissToast(item.id);
    };
    clearAllToasts();

    dispatchHomeWidgetUri("fdb://default/kb/doc-42");
    expect(activeRoute()).toBe("workspace");
    expect(activeRouteParams().pageId).toBe("doc-42");
    expect(activeRouteParams().workspaceKind).toBe("page");

    dispatchHomeWidgetUri("fdb://default/chat/conv-9");
    expect(activeRoute()).toBe("agent");
    expect(activeRouteParams().conversationId).toBe("conv-9");

    dispatchHomeWidgetUri("fdb://default/table/tbl-7");
    expect(activeRoute()).toBe("workspace");
    expect(activeRouteParams().tableId).toBe("tbl-7");
    expect(activeRouteParams().workspaceKind).toBe("table");

    dispatchHomeWidgetUri("fdb://default/bots");
    expect(activeRoute()).toBe("agent");
    expect(activeRouteParams().agentSubMode).toBe("bots");

    dispatchHomeWidgetUri("fdb://default/memory");
    expect(activeRoute()).toBe("memory");

    // Calendar is a first-class standalone route (no workspace fallback or Toast)
    clearAllToasts();
    dispatchHomeWidgetUri("fdb://default/calendar");
    expect(activeRoute()).toBe("calendar");
    expect(activeRouteParams().eventId).toBeUndefined();
    expect(visibleToasts().length).toBe(0);

    dispatchHomeWidgetUri("fdb://default/calendar/event/ev-42");
    expect(activeRoute()).toBe("calendar");
    expect(activeRouteParams().eventId).toBe("ev-42");
    expect(visibleToasts().length).toBe(0);

    // Non-standalone plugin routes must never silently no-op: they navigate AND emit a Toast
    clearAllToasts();
    dispatchHomeWidgetUri("fdb://default/meetings");
    expect(activeRoute()).toBe("workspace");
    expect(visibleToasts().length).toBeGreaterThan(0);

    clearAllToasts();
    const toastsBeforeWorkflows = visibleToasts().length;
    dispatchHomeWidgetUri("fdb://default/workflows");
    expect(activeRoute()).toBe("agent");
    expect(activeRouteParams().agentSubMode).toBe("workflows");
    expect(visibleToasts().length).toBe(toastsBeforeWorkflows);

    dispatchHomeWidgetUri("fdb://default/workflows/runs/run-42");
    expect(activeRoute()).toBe("agent");
    expect(activeRouteParams().agentSubMode).toBe("workflows");
    expect(activeRouteParams().runId).toBe("run-42");
    expect(visibleToasts().length).toBe(toastsBeforeWorkflows);

    clearAllToasts();
    dispatchHomeWidgetUri("fdb://default/unknown_plugin");
    expect(visibleToasts().length).toBeGreaterThan(0);
    clearAllToasts();
  });

  test("renders clean greeting without 本机用户, rolls back layout via Toast undo calling undoCanvas, and renders chart data vs empty state without skeleton flash", async () => {
    let undoCalledCount = 0;
    const initialWidgets: CanvasWidgetItem[] = [
      {
        id: "w-countdown",
        source_id: "builtin.countdown",
        title: "目标倒计时",
        icon: "bell",
        size: "1x1",
        supported_sizes: ["1x1", "2x1"],
        x: 0,
        y: 0,
        appearance: { surface: "inverted" },
      },
      {
        id: "w-chart-populated",
        source_id: "table.tbl-1",
        title: "研发燃尽",
        icon: "bar-chart",
        size: "2x1",
        supported_sizes: ["2x1"],
        x: 1,
        y: 0,
      },
      {
        id: "w-chart-empty",
        source_id: "table.tbl-empty",
        title: "空表图表",
        icon: "bar-chart",
        size: "1x1",
        supported_sizes: ["1x1", "2x1"],
        x: 3,
        y: 0,
      },
    ];

    const serverCanvas = {
      id: "cv-1",
      space_id: "default",
      scope_type: "home",
      title: "主页",
      revision: 1,
      is_default: true,
      updated_at: "2026-04-12T10:00:00Z",
      layout: { version: 1, columns: 4, widgets: initialWidgets },
    };

    let activeCanvasState = { ...serverCanvas };

    const offlineBase = buildOfflineCanvasNetwork();
    delete offlineBase["GET */api/v1/canvases*"];
    delete offlineBase["PUT */api/v1/canvases/*"];
    delete offlineBase["POST */api/v1/canvases/*"];

    const app = await open("./HomeTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: {
        "GET */api/v1/canvases*": () => jsonResp({ canvases: [activeCanvasState] }),
        "PUT */api/v1/canvases/cv-1": (req) => {
          const body = JSON.parse(req.body ?? "{}") as { layout?: CanvasWidgetItem[] | { version: number; columns: number; widgets: CanvasWidgetItem[] } };
          const nextLayout =
            body.layout && "widgets" in body.layout
              ? body.layout
              : activeCanvasState.layout;
          activeCanvasState = {
            ...activeCanvasState,
            layout: nextLayout,
            revision: activeCanvasState.revision + 1,
          };
          return jsonResp(activeCanvasState);
        },
        "POST */api/v1/canvases/cv-1/undo": () => {
          undoCalledCount += 1;
          activeCanvasState = {
            ...serverCanvas,
            revision: activeCanvasState.revision + 1,
          };
          return jsonResp(activeCanvasState);
        },
        "POST */api/v1/canvases/cv-1/resolve": () =>
          jsonResp({
            canvas_id: "cv-1",
            widgets: [
              {
                widget_id: "w-countdown",
                status: "ok",
                title: "目标倒计时",
                spec: {
                  kind: "countdown",
                  label: "发布节点",
                  target_at: new Date(Date.now() + 5 * 86400 * 1000).toISOString(),
                },
              },
              {
                widget_id: "w-chart-populated",
                status: "ok",
                title: "研发燃尽",
                spec: {
                  kind: "chart",
                  chart_type: "bar",
                  series: [
                    {
                      name: "燃尽",
                      data: [
                        { x: "W1", y: 12 },
                        { x: "W2", y: 19 },
                      ],
                    },
                  ],
                },
              },
              {
                widget_id: "w-chart-empty",
                status: "ok",
                title: "空表图表",
                spec: {
                  kind: "chart",
                  chart_type: "bar",
                  empty_text: "暂无图表数据",
                  series: [],
                },
              },
            ],
          }),
        ...offlineBase,
      },
    });

    await app.waitFor("id:home-view");
    await app.waitFor("id:widget-card-w-countdown");
    await app.waitFor("id:widget-card-w-chart-populated");
    await app.waitFor("id:widget-card-w-chart-empty");
    await app.waitFor("id:primitive-chart");

    const rendered = app.texts().join(" | ");
    // Greeting never renders awkward placeholder "本机用户"
    expect(rendered).not.toContain("本机用户");
    // Populated chart mounts primitive-chart; empty chart renders empty fallback cleanly
    expect(app.count("id:primitive-chart")).toBeGreaterThanOrEqual(1);
    expect(rendered).toContain("暂无图表数据");
    // Mounted widgets do not flash loading skeletons
    expect(app.count("id:widget-loading-w-chart-populated")).toBe(0);

    // Removing countdown in edit mode shows Undo toast
    await app.press("id:home-actions-menu-btn");
    await app.waitFor("id:home-edit-layout-btn");
    await app.press("id:home-edit-layout-btn");
    await app.waitFor("id:widget-remove-w-countdown");
    await app.press("id:widget-remove-w-countdown");
    await app.press("id:home-done-edit-btn");
    await app.waitFor("text:撤销");
    expect(app.count("id:widget-card-w-countdown")).toBe(0);

    // Clicking Undo calls POST /api/v1/canvases/cv-1/undo and restores countdown card
    await app.press("text:撤销");
    await app.waitFor("id:widget-card-w-countdown");
    expect(undoCalledCount).toBe(1);
    expect(app.count("id:widget-loading-w-countdown")).toBe(0);
  });
});

describe("Wave 2 Controller & View Integration", () => {
  test("SWR cache hydrates instantly on remount with zero skeleton flash", async () => {
    clearHomeSwrCache();
    const app = await open("./HomeTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildOfflineCanvasNetwork(),
    });

    await app.waitFor("id:home-view");
    await app.waitFor("id:home-recent-doc-1");

    // Unmount HomeView, then remount — SWR cache must render cards immediately with 0 skeletons
    await app.press("id:harness-mode-blank");
    await app.waitFor("id:harness-blank-view");
    await app.press("id:harness-mode-home");
    await app.waitFor("id:home-view");

    expect(app.count("id:widget-card-w-recent-docs")).toBe(1);
    expect(app.count("id:widget-loading-w-recent-docs")).toBe(0);
    expect(app.texts().join(" | ")).toContain("桌面端架构");
    clearHomeSwrCache();
  });

  test("HomeHeaderBar opens a popover dropdown without inline toolbar expansion", async () => {
    clearHomeSwrCache();
    const app = await open("./HomeTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildOfflineCanvasNetwork(),
    });

    await app.waitFor("id:home-view");
    await app.waitFor("id:widget-card-w-countdown");
    expect(app.count("id:home-ai-bar")).toBe(0);
    expect(app.count("id:home-actions-menu-btn")).toBe(1);
    expect(app.count("id:home-actions-popover")).toBe(0);

    // Clicking the icon opens the popover with all customization actions
    await app.press("id:home-actions-menu-btn");
    await app.waitFor("id:home-actions-popover");
    expect(app.count("id:home-add-widget-btn")).toBe(1);
    expect(app.count("id:home-edit-layout-btn")).toBe(1);
    expect(app.count("id:home-compact-layout-btn")).toBe(1);
    expect(app.count("id:home-new-canvas-btn")).toBe(1);
    expect(app.count("id:home-reset-default-btn")).toBe(1);

    // Triggering Compact layout works directly from the dropdown and closes popover
    await app.press("id:home-compact-layout-btn");
    await app.waitFor("text:已自动紧致整理桌面布局");
    expect(app.count("id:home-actions-popover")).toBe(0);

    // Entering edit mode only adds the compact Done button — no inline button strip
    await app.press("id:home-actions-menu-btn");
    await app.waitFor("id:home-edit-layout-btn");
    await app.press("id:home-edit-layout-btn");
    await app.waitFor("id:home-done-edit-btn");
    expect(app.count("id:home-actions-popover")).toBe(0);
    expect(app.count("id:home-canvas-tabs")).toBe(0);

    await app.press("id:home-done-edit-btn");
    expect(app.count("id:home-done-edit-btn")).toBe(0);
    clearHomeSwrCache();
  });

  test("WidgetConfigPopover supports rename, density toggle, duplicate, and targeted single-card refresh", async () => {
    clearHomeSwrCache();
    let resolveCalls = 0;
    let lastResolveCount = 0;
    const offlineBase = buildOfflineCanvasNetwork();
    delete offlineBase["GET */api/v1/canvases*"];
    delete offlineBase["PUT */api/v1/canvases/*"];
    delete offlineBase["POST */api/v1/canvases/*"];

    const baseCanvas = {
      id: "cv-micro",
      space_id: "default",
      scope_type: "home",
      title: "主页",
      revision: 1,
      is_default: true,
      updated_at: "2026-04-12T10:00:00Z",
      layout: {
        version: 1,
        columns: 4,
        widgets: [
          {
            id: "w-countdown",
            source_id: "builtin.countdown",
            title: "目标倒计时",
            icon: "bell",
            size: "1x1" as const,
            supported_sizes: ["1x1", "2x1"] as ("1x1" | "2x1")[],
            x: 0,
            y: 0,
            appearance: { surface: "inverted" as const, density: "comfortable" as const },
          },
        ],
      },
    };
    let canvasState = { ...baseCanvas };

    const app = await open("./HomeTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: {
        "GET */api/v1/canvases*": () => jsonResp({ canvases: [canvasState] }),
        "PUT */api/v1/canvases/cv-micro": (req) => {
          const body = JSON.parse(req.body ?? "{}") as { layout?: typeof canvasState.layout };
          if (body.layout) {
            canvasState = { ...canvasState, layout: body.layout, revision: canvasState.revision + 1 };
          }
          return jsonResp(canvasState);
        },
        "POST */api/v1/canvases/cv-micro/resolve": (req) => {
          resolveCalls += 1;
          const body = JSON.parse(req.body ?? "{}") as {
            layout?: { widgets?: CanvasWidgetItem[]; cards?: CanvasWidgetItem[] };
          };
          const list = body.layout?.widgets ?? body.layout?.cards ?? canvasState.layout.widgets;
          lastResolveCount = list.length;
          return jsonResp({
            canvas_id: "cv-micro",
            widgets: list.map((w) => ({
              widget_id: w.id,
              status: "ok",
              title: resolveCalls === 2 ? "目标倒计时·已刷新" : (w.title || "目标倒计时"),
              spec: {
                kind: "countdown",
                label: `刷新批次 #${resolveCalls}`,
                target_at: new Date(Date.now() + 5 * 86400 * 1000).toISOString(),
              },
            })),
          });
        },
        ...offlineBase,
      },
    });

    await app.waitFor("id:widget-card-w-countdown");

    // 1. Targeted single-card refresh (resolves only 1 card with zero global skeleton flash)
    await app.press("id:widget-more-w-countdown");
    await app.waitFor("id:widget-menu-refresh-w-countdown");
    await app.press("id:widget-menu-refresh-w-countdown");
    await app.waitFor("text:目标倒计时·已刷新");
    expect(lastResolveCount).toBe(1);
    expect(app.count("id:widget-loading-w-countdown")).toBe(0);

    // 2. Density switch to compact
    await app.press("id:widget-more-w-countdown");
    await app.waitFor("id:widget-menu-density-w-countdown-compact");
    await app.press("id:widget-menu-density-w-countdown-compact");

    // 3. Rename card (app.type appends to prefilled draft title)
    await app.press("id:widget-more-w-countdown");
    await app.waitFor("id:widget-menu-rename-input-w-countdown");
    await app.type("id:widget-menu-rename-input-w-countdown", "·冲刺");
    await app.press("id:widget-menu-rename-confirm-w-countdown");
    await app.waitFor("text:目标倒计时·冲刺");

    // 4. Duplicate card
    await app.press("id:widget-more-w-countdown");
    await app.waitFor("id:widget-menu-duplicate-w-countdown");
    await app.press("id:widget-menu-duplicate-w-countdown");
    await app.waitFor("text:目标倒计时·冲刺 副本");
    clearHomeSwrCache();
  });

  test("checklist cards support inline add and isolate toggles across multiple checklist widgets", async () => {
    clearHomeSwrCache();
    const offlineBase = buildOfflineCanvasNetwork();
    delete offlineBase["GET */api/v1/canvases*"];
    delete offlineBase["PUT */api/v1/canvases/*"];
    delete offlineBase["POST */api/v1/canvases/*"];

    let canvasState = {
      id: "cv-chk",
      space_id: "default",
      scope_type: "home",
      title: "主页",
      revision: 1,
      is_default: true,
      updated_at: "2026-04-12T10:00:00Z",
      layout: {
        version: 1,
        columns: 4,
        widgets: [
          {
            id: "w-chk-a",
            source_id: "builtin.checklist",
            title: "工作待办",
            icon: "check",
            size: "2x1" as const,
            supported_sizes: ["2x1"] as ("2x1")[],
            x: 0,
            y: 0,
            config: {
              allow_add: true,
              items: [{ id: "shared-1", label: "卡片A任务", checked: false }],
            },
          },
          {
            id: "w-chk-b",
            source_id: "builtin.checklist",
            title: "个人待办",
            icon: "check",
            size: "2x1" as const,
            supported_sizes: ["2x1"] as ("2x1")[],
            x: 2,
            y: 0,
            config: {
              allow_add: true,
              items: [{ id: "shared-1", label: "卡片B任务", checked: false }],
            },
          },
        ] as CanvasWidgetItem[],
      },
    };

    let lastPersistedWidgets: CanvasWidgetItem[] = [...canvasState.layout.widgets];

    const app = await open("./HomeTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: {
        "GET */api/v1/canvases*": () => jsonResp({ canvases: [canvasState] }),
        "PUT */api/v1/canvases/cv-chk": (req) => {
          const body = JSON.parse(req.body ?? "{}") as {
            layout?: { widgets?: CanvasWidgetItem[]; cards?: CanvasWidgetItem[] };
          };
          const incoming = body.layout?.widgets ?? body.layout?.cards;
          if (incoming) {
            lastPersistedWidgets = incoming;
            canvasState = {
              ...canvasState,
              layout: { ...canvasState.layout, widgets: incoming },
              revision: canvasState.revision + 1,
            };
          }
          return jsonResp(canvasState);
        },
        "POST */api/v1/canvases/cv-chk/resolve": () => jsonResp({ error: "fallback local" }, 500),
        ...offlineBase,
      },
    });

    await app.waitFor("id:widget-card-w-chk-a");
    await app.waitFor("id:widget-card-w-chk-b");
    await app.waitFor("text:卡片A任务");
    await app.waitFor("text:卡片B任务");

    // Add a new item in checklist A via inline input
    await app.type("id:widget-card-w-chk-a >> id:checklist-add-input", "新增研发任务");
    await app.press("id:widget-card-w-chk-a >> id:checklist-add-submit");
    await app.waitFor("text:新增研发任务");

    // Verify checklist A now has 2 items while checklist B remains untouched with 1 item
    const wA = lastPersistedWidgets.find((w) => w.id === "w-chk-a");
    const wB = lastPersistedWidgets.find((w) => w.id === "w-chk-b");
    const itemsA = (wA?.config?.items ?? []) as { id: string; label: string; checked: boolean }[];
    const itemsB = (wB?.config?.items ?? []) as { id: string; label: string; checked: boolean }[];
    expect(itemsA.length).toBe(2);
    expect(itemsB.length).toBe(1);

    // Toggle shared-1 in checklist A — must not mutate checklist B's shared-1
    await app.press("id:widget-card-w-chk-a >> id:checklist-item-shared-1");
    await app.waitFor("text:1/2");
    const afterA = (lastPersistedWidgets.find((w) => w.id === "w-chk-a")?.config?.items ?? []) as { id: string; checked: boolean }[];
    const afterB = (lastPersistedWidgets.find((w) => w.id === "w-chk-b")?.config?.items ?? []) as { id: string; checked: boolean }[];
    expect(afterA.find((i) => i.id === "shared-1")?.checked).toBe(true);
    expect(afterB.find((i) => i.id === "shared-1")?.checked).toBe(false);
    clearHomeSwrCache();
  });

  test("multi-canvas page creation, switching, and one-click gallery template application", async () => {
    clearHomeSwrCache();
    const app = await open("./HomeTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildOfflineCanvasNetwork(),
    });

    await app.waitFor("id:home-view");
    await app.waitFor("id:bento-grid");

    // Trigger new canvas dialog directly from header dropdown menu
    await app.press("id:home-actions-menu-btn");
    await app.waitFor("id:home-new-canvas-btn");
    await app.press("id:home-new-canvas-btn");
    await app.waitFor("id:home-create-canvas-dialog");

    await app.type("id:home-create-canvas-input", "专注桌面");
    await app.press("id:home-create-canvas-tpl-focus");
    await app.press("id:home-confirm-create-canvas");

    // Multi-page tabs appear and new focus canvas is active
    await app.waitFor("id:home-canvas-tabs");
    await app.waitFor("id:widget-card-w-focus-checklist");
    expect(app.texts().join(" | ")).toContain("专注桌面");

    // Switch back to the default page
    await app.press("text:主页");
    await app.waitFor("id:widget-card-w-calendar-schedule");

    // Open Gallery via dropdown menu -> Scene Templates tab and apply Knowledge Cockpit template
    await app.press("id:home-actions-menu-btn");
    await app.waitFor("id:home-add-widget-btn");
    await app.press("id:home-add-widget-btn");
    await app.waitFor("id:widget-gallery-sheet");
    await app.press("text:场景模板");
    await app.waitFor("id:gallery-apply-template-knowledge");
    await app.press("id:gallery-apply-template-knowledge");
    await app.waitFor("id:widget-card-w-kb-workspace-stats");
    clearHomeSwrCache();
  });
});

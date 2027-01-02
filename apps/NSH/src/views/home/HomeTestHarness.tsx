/**
 * Headless test harness for ADR-0004 Home Bento primitives, WidgetCardShell, and HomeView.
 * Mounted via `mount(HomeTestHarness)` for `nsh/test` `open("./HomeTestHarness.tsx", ...)`.
 */
import { type JSX, mount, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { configureApiClient } from "../../lib/api";
import { activeRoute, activeRouteParams, commandPaletteOpen } from "../../lib/store";
import type { CanvasWidgetItem, ResolvedWidgetData, WidgetPrimitiveSpec } from "../../lib/types";
import { ToneToastHost } from "../../ui";
import { HomeView } from "../HomeView";
import { clearHomeSwrCache } from "./useHomeCanvasController";
import { WidgetCardShell } from "./WidgetCardShell";

configureApiClient({
  getOrigin: () => "http://127.0.0.1:8787",
  getToken: () => "test-token",
});

interface ShowcaseItem {
  widget: CanvasWidgetItem;
  resolved: ResolvedWidgetData;
}

const SHOWCASE_SPECS: ShowcaseItem[] = [
  {
    widget: { id: "s-stat", source_id: "test.stat", title: "MRR", size: "1x1", x: 0, y: 0 },
    resolved: {
      widget_id: "s-stat",
      status: "ok",
      title: "MRR",
      spec: {
        kind: "stat",
        value: "128K",
        unit: "USD",
        label: "Monthly Recurring",
        delta: "+12%",
        delta_tone: "up",
        sparkline: [90, 102, 114, 128],
      },
    },
  },
  {
    widget: { id: "s-stat-grid", source_id: "test.sg", title: "KPIs", size: "2x1", x: 0, y: 0 },
    resolved: {
      widget_id: "s-stat-grid",
      status: "ok",
      title: "KPIs",
      spec: {
        kind: "stat_grid",
        items: [
          { label: "Active", value: "42", delta: "+3" },
          { label: "Closed", value: "19" },
        ],
      },
    },
  },
  {
    widget: {
      id: "s-countdown",
      source_id: "test.cd",
      title: "Launch",
      size: "1x1",
      x: 0,
      y: 0,
      appearance: { surface: "inverted" },
    },
    resolved: {
      widget_id: "s-countdown",
      status: "ok",
      title: "Launch",
      spec: {
        kind: "countdown",
        label: "Release v1.0",
        target_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
        sublabel: "Freeze next Friday",
      },
    },
  },
  {
    widget: { id: "s-progress", source_id: "test.prog", title: "Sprint", size: "1x1", x: 0, y: 0 },
    resolved: {
      widget_id: "s-progress",
      status: "ok",
      title: "Sprint",
      spec: {
        kind: "progress",
        label: "Completed Tasks",
        current: 7,
        total: 10,
        variant: "bar",
      },
    },
  },
  {
    widget: { id: "s-chart", source_id: "test.chart", title: "Velocity", size: "2x1", x: 0, y: 0 },
    resolved: {
      widget_id: "s-chart",
      status: "ok",
      title: "Velocity",
      spec: {
        kind: "chart",
        chart_type: "bar",
        series: [
          {
            name: "Points",
            data: [
              { x: "W1", y: 12 },
              { x: "W2", y: 18 },
              { x: "W3", y: 15 },
            ],
          },
        ],
      },
    },
  },
  {
    widget: { id: "s-calendar", source_id: "test.cal", title: "Agenda", size: "1x1", x: 0, y: 0 },
    resolved: {
      widget_id: "s-calendar",
      status: "ok",
      title: "Agenda",
      spec: {
        kind: "calendar",
        selected_date: "2027-01-01",
        events: [{ date: "2027-01-01", title: "Design Review", time: "10:00" }],
      },
    },
  },
  {
    widget: { id: "s-list", source_id: "test.list", title: "Updates", size: "1x1", x: 0, y: 0 },
    resolved: {
      widget_id: "s-list",
      status: "ok",
      title: "Updates",
      spec: {
        kind: "list",
        items: [{ id: "li-1", title: "ADR-0004 Spec", meta: "Today" }],
      },
    },
  },
  {
    widget: { id: "s-checklist", source_id: "test.chk", title: "Checklist", size: "1x1", x: 0, y: 0 },
    resolved: {
      widget_id: "s-checklist",
      status: "ok",
      title: "Checklist",
      spec: {
        kind: "checklist",
        items: [{ id: "c1", label: "Ship Bento Grid", checked: false }],
      },
    },
  },
  {
    widget: { id: "s-actions", source_id: "test.act", title: "Actions", size: "1x1", x: 0, y: 0 },
    resolved: {
      widget_id: "s-actions",
      status: "ok",
      title: "Actions",
      spec: {
        kind: "actions",
        items: [{ label: "New Chat", icon: "plus", command: "new_chat" }],
      },
    },
  },
  {
    widget: { id: "s-markdown", source_id: "test.md", title: "Brief", size: "1x1", x: 0, y: 0 },
    resolved: {
      widget_id: "s-markdown",
      status: "ok",
      title: "Brief",
      spec: {
        kind: "markdown",
        content: "# Daily Focus\n- Review PRs\n- Polish animations",
      },
    },
  },
  {
    widget: { id: "s-split", source_id: "test.split", title: "Split Card", size: "2x1", x: 0, y: 0 },
    resolved: {
      widget_id: "s-split",
      status: "ok",
      title: "Split Card",
      spec: {
        kind: "split",
        left: { kind: "stat", value: "99%", label: "Uptime" } as WidgetPrimitiveSpec,
        right: { kind: "markdown", content: "All systems healthy" } as WidgetPrimitiveSpec,
      },
    },
  },
  {
    widget: { id: "s-tabs", source_id: "test.tabs", title: "Tabbed Card", size: "2x1", x: 0, y: 0 },
    resolved: {
      widget_id: "s-tabs",
      status: "ok",
      title: "Tabbed Card",
      spec: {
        kind: "tabs",
        default_tab: "t1",
        tabs: [
          { id: "t1", label: "用量排行", content: { kind: "markdown", content: "Tab One Content" } },
          { id: "t2", label: "概览统计", content: { kind: "markdown", content: "Tab Two Content" } },
        ],
      },
    },
  },
  {
    widget: { id: "s-chart-empty", source_id: "test.chart.empty", title: "Empty Chart", size: "1x1", x: 0, y: 0 },
    resolved: {
      widget_id: "s-chart-empty",
      status: "ok",
      title: "Empty Chart",
      spec: {
        kind: "chart",
        chart_type: "bar",
        series: [{ name: "Empty", data: [] }],
      },
    },
  },
  {
    widget: { id: "s-chart-donut", source_id: "test.chart.donut", title: "Donut", size: "2x1", x: 0, y: 0 },
    resolved: {
      widget_id: "s-chart-donut",
      status: "ok",
      title: "Donut",
      spec: {
        kind: "chart",
        chart_type: "donut",
        series: [
          {
            name: "Stage",
            data: [
              { x: "需求调研", y: 19 },
              { x: "方案设计", y: 38 },
              { x: "实施交付", y: 58 },
              { x: "已验收", y: 48 },
            ],
          },
        ],
      },
    },
  },
  {
    widget: { id: "s-cal-split", source_id: "test.cal.split", title: "日程日历", size: "2x1", x: 0, y: 0 },
    resolved: {
      widget_id: "s-cal-split",
      status: "ok",
      title: "日程日历",
      spec: {
        kind: "split",
        left: {
          kind: "list",
          items: [
            { id: "ev-1", title: "新年规划会", meta: "01-01 10:00" },
            { id: "ev-2", title: "客户方案评审", meta: "01-02 14:30" },
            { id: "ev-3", title: "架构周会", meta: "01-08 16:00" },
          ],
        },
        right: {
          kind: "calendar",
          month: "2027-01",
          selected_date: "2027-01-01",
          events: [
            { date: "2027-01-01", title: "新年规划会", time: "10:00" },
            { date: "2027-01-02", title: "客户方案评审", time: "14:30" },
            { date: "2027-01-08", title: "架构周会", time: "16:00" },
          ],
        },
      },
    },
  },
  {
    widget: { id: "s-progress-seg", source_id: "test.prog.seg", title: "项目进度", size: "1x1", x: 0, y: 0 },
    resolved: {
      widget_id: "s-progress-seg",
      status: "ok",
      title: "项目进度",
      spec: {
        kind: "progress",
        label: "项目里程碑",
        current: 5,
        total: 8,
        variant: "bar",
        segments: [
          { id: "p1", label: "核心网关升级", value: 3, target: 5 },
          { id: "p2", label: "桌面端打磨", value: 2, target: 3 },
        ],
      } as WidgetPrimitiveSpec,
    },
  },
  {
    widget: { id: "s-locked", source_id: "test.locked", title: "Finance Vault", size: "1x1", x: 0, y: 0 },
    resolved: {
      widget_id: "s-locked",
      status: "locked",
      title: "Finance Vault",
      reason: "需要财务空间只读权限",
    },
  },
  {
    widget: { id: "s-unavail", source_id: "test.unavail", title: "Old Plugin", size: "1x1", x: 0, y: 0 },
    resolved: {
      widget_id: "s-unavail",
      status: "unavailable",
      title: "Old Plugin",
      reason: "插件已停用",
    },
  },
];

function HomeTestHarness(): JSX.Element {
  const mode = signal<"home" | "showcase" | "blank">("home");

  return (
    <View class="flex-1 bg-background" testID="home-test-harness">
      <View class="flex-row items-center justify-between px-3 py-1.5 bg-surface border-b border-border/60">
        <View class="flex-row items-center gap-2">
          <Button testID="harness-mode-home" onPress={() => mode.set("home")}>
            <Text class="text-base text-foreground">Home</Text>
          </Button>
          <Button testID="harness-mode-showcase" onPress={() => mode.set("showcase")}>
            <Text class="text-base text-foreground">Showcase</Text>
          </Button>
          <Button testID="harness-mode-blank" onPress={() => mode.set("blank")}>
            <Text class="text-base text-foreground">Blank</Text>
          </Button>
          <Button testID="harness-clear-swr" onPress={() => clearHomeSwrCache()}>
            <Text class="text-base text-foreground">ClearSWR</Text>
          </Button>
        </View>
        <View class="flex-row items-center gap-2">
          <Text class="text-xs text-ink-tertiary" testID="harness-route-indicator">
            {`route:${activeRoute()}|prompt:${activeRouteParams().initialPrompt ?? ""}`}
          </Text>
          <Text class="text-xs text-ink-tertiary" testID="harness-palette-indicator">
            {`palette:${commandPaletteOpen() ? "open" : "closed"}`}
          </Text>
        </View>
      </View>

      <If when={mode() === "home"}>
        <HomeView />
      </If>

      <If when={mode() === "blank"}>
        <View class="flex-1" testID="harness-blank-view" />
      </If>

      <If when={mode() === "showcase"}>
        <Scroll class="flex-1" contentClass="p-4 gap-3" testID="primitives-showcase">
          <Each of={SHOWCASE_SPECS} key={(it) => it.widget.id}>
            {(item) => (
              <View style={{ height: 220 }}>
                <WidgetCardShell
                  widget={item().widget}
                  resolved={item().resolved}
                  loading={false}
                />
              </View>
            )}
          </Each>
        </Scroll>
      </If>

      <ToneToastHost />
    </View>
  );
}

mount(HomeTestHarness);

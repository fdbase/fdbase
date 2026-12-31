/**
 * Wire Parity unit tests between FDBase Rust server Canvas/Resolve DTOs
 * (`resolver.rs` & `plugin_resolvers.rs`) and NSH frontend types.
 *
 * Uses realistic server JSON payloads covering:
 * - All 8 Core Plugin widgets (calendar_schedule, bot_triggers, bot_team_tasks,
 *   workflow_runs, project_progress, recent_meetings, pinned_memories, team_usage)
 * - Builtin table widgets (`table_chart`, `table_metric`, `table_list`) & `quick_actions`
 * - Builtin `recent_docs`, `recent_chats`, `pending_approvals`, `checklist`, `countdown`, `markdown`
 * - Status isolation (`ok`, `locked`, `unavailable`, `error` with `reason` -> `error`)
 * - Bidirectional `CanvasSummary` <-> `CanvasLayout` round-trip (including `PUT layout`)
 * - `dispatchWidgetAction` routing for both `fdb://` and `/spaces/{id}/{section}` paths
 */
import { describe, expect, test } from "nsh/test";
import { activeRoute, activeRouteParams } from "./store";
import {
  normalizeServerCanvasRecord,
  normalizeServerPrimitiveSpec,
  normalizeServerResolvedWidget,
  toServerCanvasLayout,
} from "./canvasWireAdapter";
import type { CanvasLayout } from "./types";
import { dispatchWidgetAction } from "../views/home/WidgetPrimitives";

const SPACE_ID = "sp_0192a3b4";

describe("Canvas Layout Bidirectional Wire Parity", () => {
  test("normalizes server CanvasSummary and round-trips PUT layout cleanly", () => {
    const serverSummary = {
      id: "c_0192a3b4",
      org_id: "org_1",
      space_id: SPACE_ID,
      scope_type: "home",
      owner_user_id: null,
      table_id: null,
      slug: "home",
      title: "我的桌面",
      revision: 3,
      is_personal_override: false,
      can_undo: true,
      layout: {
        schema_version: 1,
        columns: 4,
        widgets: [
          {
            id: "w_recent_docs",
            provider: "builtin",
            widget_type: "recent_docs",
            size: "2x2",
            pos: { col: 0, row: 0 },
            title: "最近文档",
            appearance: { surface: "default", accent: "neutral", density: "comfortable" },
            config: { limit: 6 },
            spec: { primitive: "list" },
          },
          {
            id: "w_cal",
            provider: "core.calendar",
            widget_type: "calendar_schedule",
            size: "2x1",
            pos: { col: 2, row: 0 },
            title: "日程日历",
            appearance: { surface: "inverted", accent: "brand", density: "comfortable" },
            config: { month: "2027-01" },
            spec: { primitive: "calendar" },
          },
          {
            id: "w_ext",
            provider: "acme.crm",
            widget_type: "pipeline_kpi",
            size: "1x1",
            pos: { col: 2, row: 1 },
            title: "CRM Pipeline",
            appearance: { surface: "default", accent: "warning", density: "compact" },
            config: { region: "apac" },
            spec: { primitive: "stat" },
          },
        ],
      },
      created_at: "2027-01-01T00:00:00Z",
      updated_at: "2027-01-01T01:00:00Z",
    };

    const record = normalizeServerCanvasRecord(serverSummary);
    expect(record.id).toBe("c_0192a3b4");
    expect(record.space_id).toBe(SPACE_ID);
    expect(record.revision).toBe(3);
    expect(record.is_default).toBe(true);
    expect(record.layout.version).toBe(1);
    expect(record.layout.columns).toBe(4);
    expect(record.layout.widgets.length).toBe(3);

    expect(record.layout.widgets[0]).toMatchObject({
      id: "w_recent_docs",
      source_id: "builtin.recent_docs",
      x: 0,
      y: 0,
      size: "2x2",
    });
    expect(record.layout.widgets[1]).toMatchObject({
      id: "w_cal",
      source_id: "core.calendar.calendar_schedule",
      x: 2,
      y: 0,
      appearance: { surface: "inverted", accent: "cobalt" },
    });
    expect(record.layout.widgets[2]).toMatchObject({
      id: "w_ext",
      source_id: "acme.crm:pipeline_kpi",
      x: 2,
      y: 1,
      appearance: { surface: "default", accent: "warning" },
    });

    // Round-trip back to PUT /api/v1/canvases/{id} wire format
    const serverPut = toServerCanvasLayout(record.layout) as {
      schema_version: number;
      columns: number;
      widgets: Record<string, unknown>[];
    };
    expect(serverPut.schema_version).toBe(1);
    expect(serverPut.columns).toBe(4);
    expect(serverPut.widgets.length).toBe(3);
    expect(serverPut.widgets[0]).toMatchObject({
      id: "w_recent_docs",
      provider: "builtin",
      widget_type: "recent_docs",
      size: "2x2",
      pos: { col: 0, row: 0 },
    });
    expect(serverPut.widgets[1]).toMatchObject({
      id: "w_cal",
      provider: "core.calendar",
      widget_type: "calendar_schedule",
      pos: { col: 2, row: 0 },
      appearance: { surface: "inverted", accent: "brand", density: "comfortable" },
    });
    expect(serverPut.widgets[2]).toMatchObject({
      id: "w_ext",
      provider: "acme.crm",
      widget_type: "pipeline_kpi",
      pos: { col: 2, row: 1 },
      appearance: { surface: "default", accent: "warning", density: "comfortable" },
    });
  });

  test("maps table.<id> sources, frontend builtin aliases, and clamps 4x2/col overflow for server validation", () => {
    const frontendLayout: CanvasLayout = {
      version: 1,
      columns: 4,
      widgets: [
        {
          id: "w-tbl-chart",
          source_id: "table.tbl_123",
          title: "需求看板",
          size: "2x1",
          x: 3, // overflows 4-col grid -> must clamp to col=2
          y: 0,
          config: { chart_type: "bar", group_by: "status" },
        },
        {
          id: "w-tbl-list",
          source_id: "table.tbl_456",
          title: "客户列表",
          size: "4x2", // server only accepts up to 4x1
          x: 0,
          y: 1,
          config: { display_mode: "list" },
        },
        {
          id: "w-approvals",
          source_id: "builtin.approvals",
          title: "待审批",
          size: "1x1",
          x: 0,
          y: 2,
        },
      ],
    };

    const wire = toServerCanvasLayout(frontendLayout) as {
      widgets: {
        id: string;
        provider: string;
        widget_type: string;
        size: string;
        pos: { col: number; row: number };
        config: Record<string, unknown>;
      }[];
    };

    expect(wire.widgets[0].provider).toBe("builtin");
    expect(wire.widgets[0].widget_type).toBe("table_chart");
    expect(wire.widgets[0].pos).toEqual({ col: 2, row: 0 });
    expect(wire.widgets[0].config.table_id).toBe("tbl_123");

    expect(wire.widgets[1].provider).toBe("builtin");
    expect(wire.widgets[1].widget_type).toBe("table_list");
    expect(wire.widgets[1].size).toBe("4x1");
    expect(wire.widgets[1].config.table_id).toBe("tbl_456");

    expect(wire.widgets[2].provider).toBe("builtin");
    expect(wire.widgets[2].widget_type).toBe("pending_approvals");
  });
});

describe("All 8 Core Plugin Resolvers Wire Parity", () => {
  test("1. calendar_schedule (1x1 calendar & 2x1 split with 1:2 ratio)", () => {
    const compact = normalizeServerResolvedWidget({
      widget_id: "w_cal_1x1",
      status: "ok",
      title: "日程日历",
      spec: {
        primitive: "calendar",
        month: "2027-01",
        markers: [
          { date: "2027-01-15", tone: "brand", count: 2, href: `/spaces/${SPACE_ID}/calendar` },
        ],
      },
    });
    expect(compact.status).toBe("ok");
    expect(compact.spec?.kind).toBe("calendar");
    if (compact.spec?.kind === "calendar") {
      expect(compact.spec.month).toBe("2027-01");
      expect(compact.spec.events?.length).toBe(1);
      expect(compact.spec.events?.[0]).toEqual({
        date: "2027-01-15",
        title: "2 项日程",
        time: undefined,
        uri: `/spaces/${SPACE_ID}/calendar`,
      });
    }

    const wide = normalizeServerResolvedWidget({
      widget_id: "w_cal_2x1",
      status: "ok",
      title: "日程日历",
      spec: {
        primitive: "split",
        ratio: "1:2",
        left: {
          primitive: "list",
          items: [
            {
              id: "ev-1",
              title: "产品周会",
              subtitle: "01-15 10:00 – 11:00",
              meta: "会议室 A",
              href: `/spaces/${SPACE_ID}/calendar`,
            },
          ],
        },
        right: {
          primitive: "calendar",
          month: "2027-01",
          markers: [
            { date: "2027-01-15", tone: "brand", count: 1, href: `/spaces/${SPACE_ID}/calendar` },
          ],
        },
      },
    });
    expect(wide.spec?.kind).toBe("split");
    if (wide.spec?.kind === "split") {
      expect(Math.abs((wide.spec.ratio ?? 0) - 1 / 3) < 0.001).toBe(true);
      expect(wide.spec.left.kind).toBe("list");
      expect(wide.spec.right.kind).toBe("calendar");
      if (wide.spec.left.kind === "list") {
        expect(wide.spec.left.items[0].uri).toBe(`/spaces/${SPACE_ID}/calendar`);
        expect(wide.spec.left.items[0].meta).toBe("会议室 A");
      }
    }
  });

  test("2 & 3. bot_triggers and bot_team_tasks normalize string badges & href", () => {
    const triggers = normalizeServerResolvedWidget({
      widget_id: "w_triggers",
      status: "ok",
      title: "Bot 定时触发器",
      spec: {
        primitive: "list",
        items: [
          {
            id: "tr-1",
            title: "每日晨报",
            subtitle: "cron: 0 9 * * *",
            meta: "2027-01-02T09:00:00+00:00",
            badge: "active",
            enabled: true,
            href: `/spaces/${SPACE_ID}/bots`,
          },
          {
            id: "tr-2",
            title: "告警巡检",
            subtitle: "event: webhook.received",
            badge: "failed",
            enabled: true,
            href: `/spaces/${SPACE_ID}/bots`,
          },
        ],
      },
    });
    expect(triggers.spec?.kind).toBe("list");
    if (triggers.spec?.kind === "list") {
      expect(triggers.spec.items[0].badge).toEqual({ label: "active", tone: "success" });
      expect(triggers.spec.items[0].uri).toBe(`/spaces/${SPACE_ID}/bots`);
      expect(triggers.spec.items[1].badge).toEqual({ label: "failed", tone: "danger" });
    }

    const teamTasks = normalizeServerResolvedWidget({
      widget_id: "w_team_tasks",
      status: "ok",
      title: "Bot 团队任务",
      spec: {
        primitive: "list",
        items: [
          {
            id: "task-1",
            title: "梳理竞品调研",
            subtitle: "已完成初稿",
            meta: "2027-01-01T10:00:00+00:00",
            badge: "running",
            href: `/spaces/${SPACE_ID}/bots`,
          },
        ],
      },
    });
    expect(teamTasks.spec?.kind).toBe("list");
    if (teamTasks.spec?.kind === "list") {
      expect(teamTasks.spec.items[0].badge).toEqual({ label: "running", tone: "warning" });
    }
  });

  test("4. workflow_runs, 6. recent_meetings, 7. pinned_memories", () => {
    const workflows = normalizeServerResolvedWidget({
      widget_id: "w_wf",
      status: "ok",
      title: "工作流运行记录",
      spec: {
        primitive: "list",
        items: [
          {
            id: "run-1",
            title: "周报汇总",
            subtitle: "summarize_step",
            meta: "2027-01-01T08:00:00+00:00",
            badge: "succeeded",
            href: `/spaces/${SPACE_ID}/workflows`,
          },
        ],
      },
    });
    expect(workflows.spec?.kind).toBe("list");
    if (workflows.spec?.kind === "list") {
      expect(workflows.spec.items[0].badge).toEqual({ label: "succeeded", tone: "success" });
      expect(workflows.spec.items[0].uri).toBe(`/spaces/${SPACE_ID}/workflows`);
    }

    const meetings = normalizeServerResolvedWidget({
      widget_id: "w_meet",
      status: "ok",
      title: "近期会议",
      spec: {
        primitive: "list",
        items: [
          {
            id: "m-1",
            title: "Q1 路线图评审",
            subtitle: "确认 Wire Parity 交付节点",
            meta: "2027-01-01T09:30:00+00:00",
            badge: "completed",
            open_action_count: 3,
            href: `/spaces/${SPACE_ID}/meetings/m-1`,
          },
        ],
      },
    });
    expect(meetings.spec?.kind).toBe("list");
    if (meetings.spec?.kind === "list") {
      expect(meetings.spec.items[0].uri).toBe(`/spaces/${SPACE_ID}/meetings/m-1`);
      expect(meetings.spec.items[0].badge?.tone).toBe("success");
    }

    const memories = normalizeServerResolvedWidget({
      widget_id: "w_mem",
      status: "ok",
      title: "置顶记忆",
      spec: {
        primitive: "list",
        items: [
          {
            id: "mem-1",
            title: "生产部署必须通过 nsh check",
            subtitle: "工程规范",
            meta: "2027-01-01T07:00:00+00:00",
            badge: "decision",
            tags: ["pinned"],
            href: `/spaces/${SPACE_ID}/memory`,
          },
        ],
      },
    });
    expect(memories.spec?.kind).toBe("list");
    if (memories.spec?.kind === "list") {
      expect(memories.spec.items[0].uri).toBe(`/spaces/${SPACE_ID}/memory`);
      expect(memories.spec.items[0].badge).toEqual({ label: "decision", tone: "neutral" });
    }
  });

  test("5. project_progress maps value/target -> current/total inside split(1:1)", () => {
    const resolved = normalizeServerResolvedWidget({
      widget_id: "w_proj",
      status: "ok",
      title: "项目进度",
      spec: {
        primitive: "split",
        ratio: "1:1",
        left: {
          primitive: "progress",
          value: 7,
          target: 10,
          segments: [{ id: "p-1", label: "Alpha", value: 7, target: 10 }],
        },
        right: {
          primitive: "list",
          items: [
            {
              id: "p-1",
              title: "Alpha",
              subtitle: "7/10 任务完成",
              badge: "active",
              href: `/spaces/${SPACE_ID}/projects/p-1`,
            },
          ],
        },
      },
    });

    expect(resolved.spec?.kind).toBe("split");
    if (resolved.spec?.kind === "split") {
      expect(resolved.spec.ratio).toBe(0.5);
      expect(resolved.spec.left.kind).toBe("progress");
      if (resolved.spec.left.kind === "progress") {
        expect(resolved.spec.left.current).toBe(7);
        expect(resolved.spec.left.total).toBe(10);
        expect(resolved.spec.left.label).toBe("Alpha");
      }
      expect(resolved.spec.right.kind).toBe("list");
    }
  });

  test("8. team_usage normalizes tabs[].spec -> content, chart(kind+points) -> series, stat_grid numbers -> strings, and locked state", () => {
    const adminResolved = normalizeServerResolvedWidget({
      widget_id: "w_usage",
      status: "ok",
      title: "团队用量统计",
      spec: {
        primitive: "tabs",
        tabs: [
          {
            id: "ranking",
            label: "用量排行",
            spec: {
              primitive: "chart",
              kind: "bar",
              points: [
                { x: "gpt-4.1", y: 42, tokens: 15500 },
                { x: "claude-sonnet-4", y: 18, tokens: 9200 },
              ],
            },
          },
          {
            id: "overview",
            label: "概览统计",
            spec: {
              primitive: "stat_grid",
              items: [
                { label: "模型请求", value: 60 },
                { label: "Token 消耗", value: 24700 },
                { label: "空间对话", value: 9 },
                { label: "审计活动", value: 18 },
              ],
            },
          },
        ],
      },
    });

    expect(adminResolved.status).toBe("ok");
    expect(adminResolved.spec?.kind).toBe("tabs");
    if (adminResolved.spec?.kind === "tabs") {
      expect(adminResolved.spec.tabs.length).toBe(2);
      const tab0 = adminResolved.spec.tabs[0];
      expect(tab0.id).toBe("ranking");
      expect(tab0.content.kind).toBe("chart");
      if (tab0.content.kind === "chart") {
        expect(tab0.content.chart_type).toBe("bar");
        expect(tab0.content.series.length).toBe(1);
        expect(tab0.content.series[0].data).toEqual([
          { x: "gpt-4.1", y: 42 },
          { x: "claude-sonnet-4", y: 18 },
        ]);
      }

      const tab1 = adminResolved.spec.tabs[1];
      expect(tab1.content.kind).toBe("stat_grid");
      if (tab1.content.kind === "stat_grid") {
        expect(tab1.content.items[0]).toEqual({
          label: "模型请求",
          value: "60",
          delta: undefined,
          delta_tone: undefined,
          hint: undefined,
          uri: undefined,
        });
        expect(tab1.content.items[1].value).toBe("24700");
      }
    }

    const locked = normalizeServerResolvedWidget({
      widget_id: "w_usage",
      status: "locked",
      title: "团队用量统计",
      reason: "仅管理员可查看团队用量",
    });
    expect(locked.status).toBe("locked");
    expect(locked.reason).toBe("仅管理员可查看团队用量");
    expect(locked.spec).toBeNull();
  });
});

describe("Builtin Table, Actions, List, Stat & Error Wire Parity", () => {
  test("table_chart converts rows[].metrics into chart_type + series", () => {
    const resolved = normalizeServerResolvedWidget(
      {
        widget_id: "w_tbl_chart",
        status: "ok",
        title: "需求分布",
        spec: {
          primitive: "chart",
          table_id: "tbl_1",
          table_name: "需求看板",
          total_groups: 2,
          rows: [
            { group: "进行中", metrics: { count: 5, points: 13 } },
            { group: "已完成", metrics: { count: 9, points: 21 } },
          ],
        },
      },
      { chart_type: "donut" },
    );

    expect(resolved.spec?.kind).toBe("chart");
    if (resolved.spec?.kind === "chart") {
      expect(resolved.spec.chart_type).toBe("donut");
      expect(resolved.spec.series.length).toBe(2);
      expect(resolved.spec.series[0]).toEqual({
        name: "count",
        data: [
          { x: "进行中", y: 5 },
          { x: "已完成", y: 9 },
        ],
      });
      expect(resolved.spec.series[1].name).toBe("points");
    }
  });

  test("table_metric extracts numeric metric from rows into stat primitive", () => {
    const resolved = normalizeServerResolvedWidget({
      widget_id: "w_tbl_metric",
      status: "ok",
      title: "总需求数",
      spec: {
        primitive: "stat",
        table_id: "tbl_1",
        table_name: "需求看板",
        total_groups: 1,
        rows: [{ group: "_all", metrics: { count: 42 } }],
      },
    });
    expect(resolved.spec?.kind).toBe("stat");
    if (resolved.spec?.kind === "stat") {
      expect(resolved.spec.value).toBe("42");
      expect(resolved.spec.label).toBe("count");
      expect(resolved.spec.hint).toBe("需求看板");
      expect(resolved.spec.uri).toBe("fdb://space/tables/tbl_1");
    }
  });

  test("table_list converts records[] into list items[]", () => {
    const resolved = normalizeServerResolvedWidget({
      widget_id: "w_tbl_list",
      status: "ok",
      title: "最新记录",
      spec: {
        primitive: "list",
        table_id: "tbl_9",
        table_name: "客户清单",
        total: 2,
        records: [
          {
            id: "rec-1",
            table_id: "tbl_9",
            data: { name: "Acme Corp", stage: "签约" },
            updated_at: "2027-01-01T12:00:00Z",
          },
        ],
      },
    });
    expect(resolved.spec?.kind).toBe("list");
    if (resolved.spec?.kind === "list") {
      expect(resolved.spec.items.length).toBe(1);
      expect(resolved.spec.items[0]).toMatchObject({
        id: "rec-1",
        title: "Acme Corp",
        subtitle: "签约",
        meta: "2027-01-01T12:00:00Z",
        uri: "fdb://space/tables/tbl_9",
      });
    }
  });

  test("quick_actions maps actions[] -> items[] with uri and inferred icons", () => {
    const resolved = normalizeServerResolvedWidget({
      widget_id: "w_qa",
      status: "ok",
      title: "快捷操作",
      spec: {
        primitive: "actions",
        actions: [
          { id: "new_chat", label: "新建对话", href: `/spaces/${SPACE_ID}/chat` },
          { id: "new_doc", label: "新建文档", href: `/spaces/${SPACE_ID}/kb` },
          { id: "open_tables", label: "多维表", href: `/spaces/${SPACE_ID}/tables` },
        ],
      },
    });
    expect(resolved.spec?.kind).toBe("actions");
    if (resolved.spec?.kind === "actions") {
      expect(resolved.spec.items.length).toBe(3);
      expect(resolved.spec.items[0]).toMatchObject({
        label: "新建对话",
        icon: "message-square",
        uri: `/spaces/${SPACE_ID}/chat`,
      });
      expect(resolved.spec.items[1]).toMatchObject({
        label: "新建文档",
        icon: "file-text",
        uri: `/spaces/${SPACE_ID}/kb`,
      });
      expect(resolved.spec.items[2]).toMatchObject({
        label: "多维表",
        icon: "table-2",
        uri: `/spaces/${SPACE_ID}/tables`,
      });
    }
  });

  test("recent_docs, pending_approvals, checklist, markdown, countdown, and error reason -> error", () => {
    const docs = normalizeServerResolvedWidget({
      widget_id: "w_docs",
      status: "ok",
      title: "最近文档",
      spec: {
        primitive: "list",
        items: [
          {
            id: "doc-1",
            title: "ADR-0004",
            updated_at: "2027-01-01T08:00:00Z",
            href: `/spaces/${SPACE_ID}/kb/documents/doc-1`,
          },
        ],
      },
    });
    expect(docs.spec?.kind).toBe("list");
    if (docs.spec?.kind === "list") {
      expect(docs.spec.items[0].meta).toBe("2027-01-01T08:00:00Z");
      expect(docs.spec.items[0].uri).toBe(`/spaces/${SPACE_ID}/kb/documents/doc-1`);
    }

    const approvals = normalizeServerPrimitiveSpec({
      primitive: "stat",
      value: 5,
      label: "待审批",
    });
    expect(approvals).toMatchObject({ kind: "stat", value: "5", label: "待审批" });

    const checklist = normalizeServerPrimitiveSpec({
      primitive: "checklist",
      items: [{ id: "c1", label: "Check parity", checked: true }],
    });
    expect(checklist).toMatchObject({
      kind: "checklist",
      items: [{ id: "c1", label: "Check parity", checked: true }],
    });

    const md = normalizeServerPrimitiveSpec(
      { primitive: "markdown" },
      { content: "# 公告\n- 联调完成" },
    );
    expect(md).toEqual({ kind: "markdown", content: "# 公告\n- 联调完成" });

    const cd = normalizeServerPrimitiveSpec(
      { primitive: "countdown" },
      { label: "发版", target_at: "2027-02-01T00:00:00Z" },
    );
    expect(cd).toMatchObject({
      kind: "countdown",
      label: "发版",
      target_at: "2027-02-01T00:00:00Z",
    });

    const err = normalizeServerResolvedWidget({
      widget_id: "w_err",
      status: "error",
      title: "坏掉的图表",
      reason: "widget config is missing 'table_id'",
    });
    expect(err.status).toBe("error");
    expect(err.reason).toBe("widget config is missing 'table_id'");
    expect(err.error).toBe("widget config is missing 'table_id'");
  });
});

describe("dispatchWidgetAction URI Routing", () => {
  test("supports both fdb:// and server /spaces/{id}/{section} paths", () => {
    dispatchWidgetAction(`/spaces/${SPACE_ID}/kb/documents/doc-42`);
    expect(activeRoute()).toBe("workspace");
    expect(activeRouteParams().workspaceKind).toBe("page");
    expect(activeRouteParams().pageId).toBe("doc-42");

    dispatchWidgetAction(`/spaces/${SPACE_ID}/chat/conv-7`);
    expect(activeRoute()).toBe("agent");
    expect(activeRouteParams().conversationId).toBe("conv-7");

    dispatchWidgetAction(`/spaces/${SPACE_ID}/tables/tbl-3`);
    expect(activeRoute()).toBe("workspace");
    expect(activeRouteParams().workspaceKind).toBe("table");
    expect(activeRouteParams().tableId).toBe("tbl-3");

    dispatchWidgetAction(`/spaces/${SPACE_ID}/bots`);
    expect(activeRoute()).toBe("bots");

    dispatchWidgetAction(`/spaces/${SPACE_ID}/workflows`);
    expect(activeRoute()).toBe("plugins");

    dispatchWidgetAction(`/spaces/${SPACE_ID}/memory`);
    expect(activeRoute()).toBe("memory");

    dispatchWidgetAction("fdb://space/pages/doc-99");
    expect(activeRoute()).toBe("workspace");
    expect(activeRouteParams().workspaceKind).toBe("page");
    expect(activeRouteParams().pageId).toBe("doc-99");
  });
});

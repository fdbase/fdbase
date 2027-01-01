/**
 * Curated, 100% domain-agnostic Tone UI Home Desktop templates (ADR-0004).
 *
 * Each preset produces a balanced, zero-overlap 4-column Bento `CanvasLayout`
 * ready to render out of the box across light/dark surfaces.
 */
import { t } from "../../lib/i18n";
import type { CanvasLayout } from "../../lib/types";

export type HomeTemplateId = "overview" | "focus" | "knowledge";

export interface HomeTemplatePreset {
  id: HomeTemplateId;
  titleZh: string;
  titleEn: string;
  descZh: string;
  descEn: string;
  icon: string;
  buildLayout: () => CanvasLayout;
}

function defaultCountdownTargetIso(): string {
  return new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();
}

function buildOverviewLayout(): CanvasLayout {
  const targetDate = defaultCountdownTargetIso();
  return {
    version: 1,
    columns: 4,
    widgets: [
      {
        id: "w-calendar-schedule",
        source_id: "core.calendar.calendar_schedule",
        title: t("widget.plugin.calendarSchedule"),
        icon: "calendar",
        size: "2x1",
        supported_sizes: ["1x1", "2x1", "2x2"],
        x: 0,
        y: 0,
        appearance: { surface: "default" },
        uri: "fdb://space/pages",
      },
      {
        id: "w-recent-chats",
        source_id: "builtin.recent_chats",
        title: t("widget.default.recentChats"),
        icon: "message-square",
        size: "1x1",
        supported_sizes: ["1x1", "2x1", "1x2"],
        x: 2,
        y: 0,
        appearance: { surface: "default" },
        uri: "fdb://space/agent",
      },
      {
        id: "w-bot-triggers",
        source_id: "core.bots.bot_triggers",
        title: t("widget.plugin.botTriggers"),
        icon: "refresh-cw",
        size: "1x1",
        supported_sizes: ["1x1", "2x1"],
        x: 3,
        y: 0,
        appearance: { surface: "default" },
        uri: "fdb://space/bots",
      },
      {
        id: "w-recent-docs",
        source_id: "builtin.recent_docs",
        title: t("widget.default.recentDocs"),
        icon: "file-text",
        size: "1x1",
        supported_sizes: ["1x1", "2x1", "1x2"],
        x: 0,
        y: 1,
        appearance: { surface: "default" },
        uri: "fdb://space/pages",
      },
      {
        id: "w-tables-overview",
        source_id: "builtin.tables_overview",
        title: t("widget.default.tablesOverview"),
        icon: "table-2",
        size: "1x1",
        supported_sizes: ["1x1", "2x1", "2x2"],
        x: 1,
        y: 1,
        appearance: { surface: "default" },
        uri: "fdb://space/tables",
      },
      {
        id: "w-pinned-memories",
        source_id: "core.memory.pinned_memories",
        title: t("widget.plugin.pinnedMemories"),
        icon: "brain",
        size: "1x1",
        supported_sizes: ["1x1", "2x1"],
        x: 2,
        y: 1,
        appearance: { surface: "default" },
        uri: "fdb://space/memory",
      },
      {
        id: "w-countdown",
        source_id: "builtin.countdown",
        title: t("widget.default.countdown"),
        icon: "bell",
        size: "1x1",
        supported_sizes: ["1x1", "2x1"],
        x: 3,
        y: 1,
        appearance: { surface: "inverted" },
        config: {
          label: t("widget.default.countdownLabel"),
          target_at: targetDate,
        },
      },
    ],
  };
}

function buildFocusLayout(): CanvasLayout {
  const targetDate = defaultCountdownTargetIso();
  return {
    version: 1,
    columns: 4,
    widgets: [
      {
        id: "w-focus-checklist",
        source_id: "builtin.checklist",
        title: t("widget.default.checklist"),
        icon: "check",
        size: "2x2",
        supported_sizes: ["1x1", "2x1", "1x2", "2x2"],
        x: 0,
        y: 0,
        appearance: { surface: "default" },
        config: {
          allow_add: true,
          items: [],
        },
      },
      {
        id: "w-focus-schedule",
        source_id: "core.calendar.calendar_schedule",
        title: t("widget.plugin.calendarSchedule"),
        icon: "calendar",
        size: "2x1",
        supported_sizes: ["1x1", "2x1", "2x2"],
        x: 2,
        y: 0,
        appearance: { surface: "default" },
        uri: "fdb://space/pages",
      },
      {
        id: "w-focus-approvals",
        source_id: "builtin.approvals",
        title: t("widget.default.approvals"),
        icon: "bell",
        size: "1x1",
        supported_sizes: ["1x1", "2x1"],
        x: 2,
        y: 1,
        appearance: { surface: "default" },
        uri: "fdb://space/agent",
      },
      {
        id: "w-focus-countdown",
        source_id: "builtin.countdown",
        title: t("widget.default.countdown"),
        icon: "bell",
        size: "1x1",
        supported_sizes: ["1x1", "2x1"],
        x: 3,
        y: 1,
        appearance: { surface: "inverted" },
        config: {
          label: t("widget.default.countdownLabel"),
          target_at: targetDate,
        },
      },
    ],
  };
}

function buildKnowledgeLayout(): CanvasLayout {
  return {
    version: 1,
    columns: 4,
    widgets: [
      {
        id: "w-kb-recent-docs",
        source_id: "builtin.recent_docs",
        title: t("widget.default.recentDocs"),
        icon: "file-text",
        size: "2x1",
        supported_sizes: ["1x1", "2x1", "1x2"],
        x: 0,
        y: 0,
        appearance: { surface: "default" },
        uri: "fdb://space/pages",
      },
      {
        id: "w-kb-tables",
        source_id: "builtin.tables_overview",
        title: t("widget.default.tablesOverview"),
        icon: "table-2",
        size: "2x1",
        supported_sizes: ["1x1", "2x1", "2x2"],
        x: 2,
        y: 0,
        appearance: { surface: "default" },
        uri: "fdb://space/tables",
      },
      {
        id: "w-kb-memories",
        source_id: "core.memory.pinned_memories",
        title: t("widget.plugin.pinnedMemories"),
        icon: "brain",
        size: "1x1",
        supported_sizes: ["1x1", "2x1"],
        x: 0,
        y: 1,
        appearance: { surface: "default" },
        uri: "fdb://space/memory",
      },
      {
        id: "w-kb-quick-actions",
        source_id: "builtin.quick_actions",
        title: t("widget.default.quickActions"),
        icon: "blocks",
        size: "1x1",
        supported_sizes: ["1x1", "2x1"],
        x: 1,
        y: 1,
        appearance: { surface: "default" },
      },
      {
        id: "w-kb-workspace-stats",
        source_id: "builtin.workspace_stats",
        title: t("widget.default.workspaceStats"),
        icon: "brain",
        size: "2x1",
        supported_sizes: ["1x1", "2x1", "4x1"],
        x: 2,
        y: 1,
        appearance: { surface: "default" },
      },
    ],
  };
}

export const HOME_TEMPLATES: HomeTemplatePreset[] = [
  {
    id: "overview",
    titleZh: "全能总控",
    titleEn: "All-in-One Overview",
    descZh: "经典 4 列均衡 Bento 布局，一屏总览日程、对话、自动化、文档与里程碑",
    descEn: "Balanced 4-column Bento desk covering schedule, chats, triggers, docs, and milestones",
    icon: "blocks",
    buildLayout: buildOverviewLayout,
  },
  {
    id: "focus",
    titleZh: "专注执行",
    titleEn: "Deep Focus",
    descZh: "极简高信噪比 4 卡聚焦：待办清单、今日日程、待审批与核心倒计时",
    descEn: "High-signal 4-card desk with checklist, schedule, approvals, and countdown",
    icon: "check",
    buildLayout: buildFocusLayout,
  },
  {
    id: "knowledge",
    titleZh: "知识与数据驾驶舱",
    titleEn: "Knowledge & Data Cockpit",
    descZh: "聚焦最近文档、多维数据表、记忆中枢、快捷入口与空间关键指标",
    descEn: "Combines recent docs, data tables, memory hub, quick actions, and workspace metrics",
    icon: "book-open",
    buildLayout: buildKnowledgeLayout,
  },
];

export function getHomeTemplates(): HomeTemplatePreset[] {
  return HOME_TEMPLATES;
}

export function buildHomeTemplateLayout(id: HomeTemplateId): CanvasLayout {
  const preset = HOME_TEMPLATES.find((item) => item.id === id) ?? HOME_TEMPLATES[0];
  return preset.buildLayout();
}

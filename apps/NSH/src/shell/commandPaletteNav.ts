/**
 * CommandPalette navigation item catalog builder (respects space plugin toggles).
 */
import type { CommandItem } from "nsh/base";
import { t } from "../lib/i18n";
import { getRouteShortcutCombo, getWorkbenchShortcutCombo } from "../lib/shortcuts";
import { activeRoute, activeRouteParams, activeSpace, isSpacePluginEnabled } from "../lib/store";

function isCalendarPluginEnabled(): boolean {
  const enabled = activeSpace()?.enabled_plugins;
  if (!Array.isArray(enabled)) return true;
  return enabled.includes("core.calendar") || enabled.includes("calendar");
}

export function buildNavItems(): CommandItem[] {
  const cur = activeRoute();
  return [
    {
      id: "nav:home",
      label: t("cmd.nav.home"),
      group: t("cmd.group.nav"),
      shortcut: getRouteShortcutCombo("home"),
      checked: cur === "home",
      keywords: ["home", "workspace", "主页"],
    },
    {
      id: "nav:workspace",
      label: t("cmd.nav.workspace"),
      group: t("cmd.group.nav"),
      shortcut: getRouteShortcutCombo("workspace"),
      checked: cur === "workspace" || cur === "pages" || cur === "tables" || cur === "files",
      keywords: ["workspace", "knowledge", "kb", "知识", "知识库", "文档", "数据表", "文件"],
    },
    {
      id: "nav:pages",
      label: t("cmd.nav.pages"),
      group: t("cmd.group.nav"),
      keywords: ["pages", "kb", "markdown", "文档"],
    },
    {
      id: "nav:tables",
      label: t("cmd.nav.tables"),
      group: t("cmd.group.nav"),
      keywords: ["tables", "grid", "kanban", "数据表"],
    },
    {
      id: "nav:files",
      label: t("cmd.nav.files"),
      group: t("cmd.group.nav"),
      keywords: ["files", "workspace", "文件"],
    },
    {
      id: "nav:memory",
      label: t("cmd.nav.memory"),
      group: t("cmd.group.nav"),
      shortcut: getRouteShortcutCombo("memory"),
      checked: cur === "memory",
      keywords: ["memory", "recall", "记忆"],
    },
    {
      id: "nav:agent",
      label: t("cmd.nav.agent"),
      group: t("cmd.group.nav"),
      shortcut: getRouteShortcutCombo("agent"),
      checked: cur === "agent" && (activeRouteParams().agentSubMode ?? "chat") === "chat",
      keywords: ["agent", "chat", "communication", "terminal", "diff", "沟通", "对话", "消息", "联系人", "话题", "总管"],
    },
    ...(isSpacePluginEnabled("core.bots")
      ? [
          {
            id: "nav:bots",
            label: t("cmd.nav.bots"),
            group: t("cmd.group.nav"),
            shortcut: getRouteShortcutCombo("bots"),
            checked: cur === "agent" && activeRouteParams().agentSubMode === "bots",
            keywords: ["bots", "colleagues", "team", "roles", "专职岗位", "AI 同事"],
          },
        ]
      : []),
    ...(isCalendarPluginEnabled()
      ? [
          {
            id: "nav:calendar",
            label: t("cmd.nav.calendar"),
            group: t("cmd.group.nav"),
            shortcut: getRouteShortcutCombo("calendar"),
            checked: cur === "calendar",
            keywords: ["calendar", "schedule", "events", "freebusy", "ics", "日历", "日程", "排期"],
          },
        ]
      : []),
    {
      id: "nav:meetings",
      label: t("cmd.nav.meetings"),
      group: t("cmd.group.nav"),
      shortcut: getRouteShortcutCombo("meetings"),
      checked: cur === "meetings",
      keywords: ["meetings", "audio", "record", "minutes", "会议", "录音", "纪要"],
    },
    ...(isSpacePluginEnabled("core.workflows")
      ? [
          {
            id: "nav:workflows",
            label: t("cmd.nav.workflows"),
            group: t("cmd.group.nav"),
            checked: cur === "agent" && activeRouteParams().agentSubMode === "workflows",
            keywords: ["workflows", "dag", "automation", "runs", "工作流", "自动化", "编排"],
          },
        ]
      : []),
    {
      id: "nav:approvals",
      label: t("cmd.nav.approvals"),
      group: t("cmd.group.nav"),
      checked: cur === "settings" && activeRouteParams().settingsSection === "approvals",
      keywords: ["approvals", "hitl", "review", "audit", "审批", "审批记录", "审批日志", "审批中心"],
    },
    {
      id: "nav:plugins",
      label: t("cmd.nav.plugins"),
      group: t("cmd.group.nav"),
      shortcut: getRouteShortcutCombo("plugins"),
      checked: cur === "plugins",
      keywords: ["plugins", "marketplace", "store", "插件", "插件市场", "商店"],
    },
    {
      id: "nav:settings",
      label: t("cmd.nav.settings"),
      group: t("cmd.group.nav"),
      shortcut: getWorkbenchShortcutCombo("nav.preferences"),
      checked: cur === "settings",
      keywords: [
        "settings",
        "appearance",
        "typography",
        "font",
        "fonts",
        "servers",
        "audio",
        "设置",
        "外观",
        "字体",
        "排版",
      ],
    },
  ];
}

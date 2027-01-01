/**
 * Home Bento Canvas defaults, plugin source registry, local `Storage`
 * persistence, and offline fallback resolver.
 *
 * Pure discrete grid algorithms live in `./gridEngine.ts` and are re-exported
 * here for 100% backward compatibility.
 */
import { Storage } from "nsh";
import { t } from "../../lib/i18n";
import type {
  ApprovalItem,
  CanvasLayout,
  CanvasRecord,
  CanvasSourcesResponse,
  CanvasWidgetItem,
  CanvasWidgetSourceItem,
  ConversationItem,
  KbNode,
  ResolvedWidgetData,
  TableSchema,
  WidgetChecklistItem,
} from "../../lib/types";
import { formatShortDateTime } from "../workspace/workspaceData";
import { buildHomeTemplateLayout, type HomeTemplateId } from "./templates";

export {
  ALL_WIDGET_SIZES,
  compactGridLayout,
  computeGridRows,
  findNextFreeSlot,
  moveWidgetToCell,
  nudgeWidget,
  packGrid,
  previewMoveGrid,
  resizeWidget,
  resolveGridColumns,
  shiftWidgetOrder,
  sizeToSpan,
  type GridSpan,
  type NudgeDirection,
} from "./gridEngine";

export {
  buildHomeTemplateLayout,
  getHomeTemplates,
  HOME_TEMPLATES,
  type HomeTemplateId,
  type HomeTemplatePreset,
} from "./templates";

/* ── Core Plugin Widget Metadata & Default Home Template ────────────── */

export function getPluginDisplayLabel(pluginId?: string): string {
  switch (pluginId) {
    case "core.calendar":
      return t("widget.plugin.label.calendar");
    case "core.bots":
      return t("widget.plugin.label.bots");
    case "core.workflows":
      return t("widget.plugin.label.workflows");
    case "core.projects":
      return t("widget.plugin.label.projects");
    case "core.meetings":
      return t("widget.plugin.label.meetings");
    case "core.memory":
      return t("widget.plugin.label.memory");
    case "core.usage":
      return t("widget.plugin.label.usage");
    default:
      return pluginId || "";
  }
}

export function normalizeWidgetSourceKey(sourceId: string): string {
  if (sourceId.startsWith("builtin.")) return sourceId;
  if (sourceId.startsWith("table.")) return sourceId;
  const parts = sourceId.split(".");
  return parts[parts.length - 1] || sourceId;
}

export type WidgetQuickAddRoute =
  | "new_doc"
  | "agent"
  | "tables"
  | "bots"
  | "memory"
  | "plugins"
  | "pages";

/**
 * Maps a widget source to its header `+` quick-add action, or `null` when
 * the widget has no direct quick-create flow (Occam's razor — zero dead/redundant `+` buttons).
 */
export function resolveWidgetQuickAddRoute(sourceId: string): WidgetQuickAddRoute | null {
  const key = normalizeWidgetSourceKey(sourceId);
  switch (key) {
    case "builtin.calendar_docs":
    case "builtin.recent_docs":
    case "recent_docs":
      return "new_doc";
    case "builtin.recent_chats":
    case "recent_chats":
      return "agent";
    case "builtin.tables_overview":
      return "tables";
    case "bot_triggers":
    case "bot_team_tasks":
      return "bots";
    case "pinned_memories":
      return "memory";
    default:
      if (sourceId.startsWith("table.")) return "tables";
      return null;
  }
}

export function getCorePluginWidgetSources(
  enabledPlugins?: readonly string[] | null,
): CanvasWidgetSourceItem[] {
  const hasFilter = Array.isArray(enabledPlugins);
  const enabledSet = hasFilter ? new Set(enabledPlugins) : null;
  const isEnabled = (pluginId: string) => (enabledSet ? enabledSet.has(pluginId) : true);

  return [
    {
      source_id: "core.calendar.calendar_schedule",
      category: "plugin",
      plugin_id: "core.calendar",
      widget_type: "calendar_schedule",
      title: t("widget.plugin.calendarSchedule"),
      description: t("widget.plugin.calendarScheduleDesc"),
      icon: "calendar",
      default_size: "2x1",
      supported_sizes: ["1x1", "2x1", "2x2"],
      default_appearance: { surface: "default" },
      uri: "fdb://space/pages",
      open_route: "pages",
      enabled: isEnabled("core.calendar"),
    },
    {
      source_id: "core.bots.bot_triggers",
      category: "plugin",
      plugin_id: "core.bots",
      widget_type: "bot_triggers",
      title: t("widget.plugin.botTriggers"),
      description: t("widget.plugin.botTriggersDesc"),
      icon: "refresh-cw",
      default_size: "1x1",
      supported_sizes: ["1x1", "2x1"],
      default_appearance: { surface: "default" },
      uri: "fdb://space/bots",
      open_route: "bots",
      create_command: "new_bot",
      enabled: isEnabled("core.bots"),
    },
    {
      source_id: "core.bots.bot_team_tasks",
      category: "plugin",
      plugin_id: "core.bots",
      widget_type: "bot_team_tasks",
      title: t("widget.plugin.botTeamTasks"),
      description: t("widget.plugin.botTeamTasksDesc"),
      icon: "users",
      default_size: "1x1",
      supported_sizes: ["1x1", "2x1"],
      default_appearance: { surface: "default" },
      uri: "fdb://space/bots",
      open_route: "bots",
      create_command: "new_bot",
      enabled: isEnabled("core.bots"),
    },
    {
      source_id: "core.workflows.workflow_runs",
      category: "plugin",
      plugin_id: "core.workflows",
      widget_type: "workflow_runs",
      title: t("widget.plugin.workflowRuns"),
      description: t("widget.plugin.workflowRunsDesc"),
      icon: "git-branch",
      default_size: "1x1",
      supported_sizes: ["1x1", "2x1"],
      default_appearance: { surface: "default" },
      uri: "fdb://space/plugins",
      open_route: "plugins",
      enabled: isEnabled("core.workflows"),
    },
    {
      source_id: "core.projects.project_progress",
      category: "plugin",
      plugin_id: "core.projects",
      widget_type: "project_progress",
      title: t("widget.plugin.projectProgress"),
      description: t("widget.plugin.projectProgressDesc"),
      icon: "check",
      default_size: "2x1",
      supported_sizes: ["1x1", "2x1", "2x2"],
      default_appearance: { surface: "default" },
      uri: "fdb://space/tables",
      open_route: "tables",
      enabled: isEnabled("core.projects"),
    },
    {
      source_id: "core.meetings.recent_meetings",
      category: "plugin",
      plugin_id: "core.meetings",
      widget_type: "recent_meetings",
      title: t("widget.plugin.recentMeetings"),
      description: t("widget.plugin.recentMeetingsDesc"),
      icon: "mic",
      default_size: "1x1",
      supported_sizes: ["1x1", "2x1"],
      default_appearance: { surface: "default" },
      uri: "fdb://space/pages",
      open_route: "pages",
      enabled: isEnabled("core.meetings"),
    },
    {
      source_id: "core.memory.pinned_memories",
      category: "plugin",
      plugin_id: "core.memory",
      widget_type: "pinned_memories",
      title: t("widget.plugin.pinnedMemories"),
      description: t("widget.plugin.pinnedMemoriesDesc"),
      icon: "brain",
      default_size: "1x1",
      supported_sizes: ["1x1", "2x1"],
      default_appearance: { surface: "default" },
      uri: "fdb://space/memory",
      open_route: "memory",
      enabled: isEnabled("core.memory"),
    },
    {
      source_id: "core.usage.team_usage",
      category: "plugin",
      plugin_id: "core.usage",
      widget_type: "team_usage",
      title: t("widget.plugin.teamUsage"),
      description: t("widget.plugin.teamUsageDesc"),
      icon: "laptop",
      default_size: "2x1",
      supported_sizes: ["1x1", "2x1", "2x2"],
      default_appearance: { surface: "default" },
      uri: "fdb://space/settings",
      open_route: "settings",
      enabled: isEnabled("core.usage"),
    },
  ];
}

export function createDefaultHomeLayout(templateId: HomeTemplateId = "overview"): CanvasLayout {
  return buildHomeTemplateLayout(templateId);
}

export function createDefaultCanvasRecord(
  spaceId: string,
  templateId: HomeTemplateId = "overview",
): CanvasRecord {
  return {
    id: `local-home-${spaceId}`,
    space_id: spaceId,
    scope_type: "home",
    title: t("home.pageDefault"),
    layout: createDefaultHomeLayout(templateId),
    revision: 1,
    is_default: true,
    updated_at: new Date().toISOString(),
  };
}

export function getBuiltinWidgetSources(
  tables: readonly TableSchema[],
  enabledPlugins?: readonly string[] | null,
): CanvasSourcesResponse {
  const builtins: CanvasWidgetSourceItem[] = [
    {
      source_id: "builtin.recent_docs",
      category: "builtin",
      title: t("widget.default.recentDocs"),
      icon: "file-text",
      default_size: "1x1",
      supported_sizes: ["1x1", "2x1", "1x2"],
      default_appearance: { surface: "default" },
      uri: "fdb://space/pages",
    },
    {
      source_id: "builtin.calendar_docs",
      category: "builtin",
      title: t("widget.default.calendarDocs"),
      icon: "book-open",
      default_size: "2x1",
      supported_sizes: ["2x1", "2x2", "4x1"],
      default_appearance: { surface: "default" },
      uri: "fdb://space/pages",
    },
    {
      source_id: "builtin.recent_chats",
      category: "builtin",
      title: t("widget.default.recentChats"),
      icon: "message-square",
      default_size: "1x1",
      supported_sizes: ["1x1", "2x1", "1x2"],
      default_appearance: { surface: "default" },
      uri: "fdb://space/agent",
    },
    {
      source_id: "builtin.tables_overview",
      category: "builtin",
      title: t("widget.default.tablesOverview"),
      icon: "table-2",
      default_size: "2x1",
      supported_sizes: ["1x1", "2x1", "2x2"],
      default_appearance: { surface: "default" },
      uri: "fdb://space/tables",
    },
    {
      source_id: "builtin.checklist",
      category: "builtin",
      title: t("widget.default.checklist"),
      icon: "check",
      default_size: "1x1",
      supported_sizes: ["1x1", "2x1", "1x2", "2x2"],
      default_appearance: { surface: "default" },
      default_config: { allow_add: true, items: [] },
    },
    {
      source_id: "builtin.quick_capture",
      category: "builtin",
      title: t("widget.action.quickCapture"),
      icon: "plus",
      default_size: "2x1",
      supported_sizes: ["1x1", "2x1", "4x1"],
      default_appearance: { surface: "default" },
      default_config: { submit_command: "quick_capture" },
    },
    {
      source_id: "builtin.countdown",
      category: "builtin",
      title: t("widget.default.countdown"),
      icon: "bell",
      default_size: "1x1",
      supported_sizes: ["1x1", "2x1"],
      default_appearance: { surface: "inverted" },
    },
    {
      source_id: "builtin.workspace_stats",
      category: "builtin",
      title: t("widget.default.workspaceStats"),
      icon: "brain",
      default_size: "2x1",
      supported_sizes: ["1x1", "2x1", "4x1"],
      default_appearance: { surface: "default" },
    },
    {
      source_id: "builtin.quick_actions",
      category: "builtin",
      title: t("widget.default.quickActions"),
      icon: "blocks",
      default_size: "1x1",
      supported_sizes: ["1x1", "2x1"],
      default_appearance: { surface: "default" },
    },
    {
      source_id: "builtin.approvals",
      category: "builtin",
      title: t("widget.default.approvals"),
      icon: "bell",
      default_size: "1x1",
      supported_sizes: ["1x1", "2x1"],
      default_appearance: { surface: "default" },
      uri: "fdb://space/agent",
    },
  ];

  const groupableTypes = new Set(["select", "multi_select", "date", "text", "boolean"]);
  const tableSources: CanvasWidgetSourceItem[] = tables.map((tbl) => {
    const defaultGroupBy =
      tbl.fields.find((f) => f.type === "select")?.key ??
      tbl.fields.find((f) => groupableTypes.has(f.type))?.key ??
      null;
    return {
      source_id: `table.${tbl.id}`,
      category: "table",
      title: tbl.name,
      description: tbl.description ?? undefined,
      icon: "table-2",
      default_size: "2x1",
      supported_sizes: ["1x1", "2x1", "2x2"],
      default_appearance: { surface: "default" },
      table_id: tbl.id,
      uri: `fdb://space/tables/${tbl.id}`,
      fields: tbl.fields,
      default_config: {
        table_id: tbl.id,
        chart_type: "bar",
        agg_op: "count",
        agg_field: null,
        group_by: defaultGroupBy,
        aggregate: {
          group_by: defaultGroupBy ? { field: defaultGroupBy } : null,
          metrics: [{ alias: "value", op: "count", field: null }],
          limit: 12,
        },
      },
    };
  });

  const plugins = getCorePluginWidgetSources(enabledPlugins);

  return { builtins, tables: tableSources, plugins };
}

/* ── Local Storage Persistence (Offline Fallback) ────────────────────── */

function storageKey(spaceId: string): string {
  return `fdbase.home.canvas.v1.${spaceId}`;
}

export async function loadLocalCanvases(spaceId: string): Promise<CanvasRecord[] | null> {
  try {
    const raw = await Storage.getItem(storageKey(spaceId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CanvasRecord[];
    if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    return null;
  } catch {
    return null;
  }
}

export function saveLocalCanvases(spaceId: string, canvases: CanvasRecord[]): void {
  try {
    void Storage.setItem(storageKey(spaceId), JSON.stringify(canvases));
  } catch {
    // ignore storage quota errors
  }
}

/* ── Local Offline Resolver (Builds Standard Primitives from Live Workspace Data) ── */

export interface LocalWorkspaceSnapshot {
  spaceId: string;
  docs: KbNode[];
  tables: TableSchema[];
  conversations: ConversationItem[];
  approvals: ApprovalItem[];
  userRole?: string;
}

export function resolveWidgetsLocally(
  widgets: readonly CanvasWidgetItem[],
  snapshot: LocalWorkspaceSnapshot,
): Record<string, ResolvedWidgetData> {
  const out: Record<string, ResolvedWidgetData> = {};
  const todayIso = new Date().toISOString().slice(0, 10);
  const sortedDocs = [...snapshot.docs]
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    .slice(0, 6);
  const sortedTables = [...snapshot.tables]
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    .slice(0, 6);
  const sortedConvs = [...snapshot.conversations]
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    .slice(0, 5);
  const pendingApprovals = snapshot.approvals.filter((a) => a.status === "pending");

  for (const w of widgets) {
    const baseTitle = w.title || w.source_id;
    const key = normalizeWidgetSourceKey(w.source_id);

    if (w.source_id === "builtin.recent_docs" || key === "recent_docs") {
      out[w.id] = {
        widget_id: w.id,
        status: "ok",
        title: w.title || t("widget.default.recentDocs"),
        icon: w.icon || "file-text",
        uri: "fdb://space/pages",
        spec: {
          kind: "list",
          empty_text: t("home.noDocs"),
          items: sortedDocs.map((d) => ({
            id: `home-recent-${d.id}`,
            title: d.title,
            meta: formatShortDateTime(d.updated_at),
            icon: d.kind === "file" ? "folder" : "file-text",
            uri: d.kind === "file" ? `fdb://space/files/${d.id}` : `fdb://space/pages/${d.id}`,
          })),
        },
      };
    } else if (w.source_id === "builtin.calendar_docs") {
      out[w.id] = {
        widget_id: w.id,
        status: "ok",
        title: w.title || t("widget.default.calendarDocs"),
        icon: w.icon || "book-open",
        uri: "fdb://space/pages",
        spec: {
          kind: "split",
          ratio: 0.45,
          left: {
            kind: "calendar",
            selected_date: todayIso,
            events: sortedDocs.slice(0, 3).map((d) => ({
              date: (d.updated_at || new Date().toISOString()).slice(0, 10),
              title: d.title,
              uri: d.kind === "file" ? `fdb://space/files/${d.id}` : `fdb://space/pages/${d.id}`,
            })),
          },
          right: {
            kind: "list",
            empty_text: t("home.noDocs"),
            items: sortedDocs.map((d) => ({
              id: `home-recent-${d.id}`,
              title: d.title,
              meta: formatShortDateTime(d.updated_at),
              icon: d.kind === "file" ? "folder" : "file-text",
              uri: d.kind === "file" ? `fdb://space/files/${d.id}` : `fdb://space/pages/${d.id}`,
            })),
          },
        },
      };
    } else if (w.source_id === "builtin.recent_chats" || key === "recent_chats") {
      out[w.id] = {
        widget_id: w.id,
        status: "ok",
        title: w.title || t("widget.default.recentChats"),
        icon: w.icon || "message-square",
        uri: "fdb://space/agent",
        spec: {
          kind: "list",
          empty_text: t("agent.threads.empty"),
          items: sortedConvs.map((c) => ({
            id: `home-conv-${c.id}`,
            title: c.title,
            meta: formatShortDateTime(c.updated_at),
            icon: "message-square",
            uri: `fdb://space/agent/${c.id}`,
            badge: c.needs_approval
              ? { label: t("notif.needsYou"), tone: "warning" }
              : undefined,
          })),
        },
      };
    } else if (w.source_id === "builtin.tables_overview") {
      out[w.id] = {
        widget_id: w.id,
        status: "ok",
        title: w.title || t("widget.default.tablesOverview"),
        icon: w.icon || "table-2",
        uri: "fdb://space/tables",
        spec: {
          kind: "list",
          empty_text: t("tables.emptyList"),
          items: sortedTables.map((tb) => ({
            id: `home-table-${tb.id}`,
            title: tb.name,
            meta:
              tb.record_count != null
                ? `${tb.record_count}`
                : formatShortDateTime(tb.updated_at),
            icon: "table-2",
            uri: `fdb://space/tables/${tb.id}`,
          })),
        },
      };
    } else if (w.source_id === "builtin.countdown") {
      const cfg = (w.config ?? {}) as { label?: string; target_at?: string; sublabel?: string };
      const fallbackDate = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();
      out[w.id] = {
        widget_id: w.id,
        status: "ok",
        title: w.title || t("widget.default.countdown"),
        icon: w.icon || "bell",
        spec: {
          kind: "countdown",
          label: cfg.label || t("widget.default.countdownLabel"),
          target_at: cfg.target_at || fallbackDate,
          sublabel: cfg.sublabel,
          unit: "days",
        },
      };
    } else if (w.source_id === "builtin.checklist") {
      const cfg = (w.config ?? {}) as {
        allow_add?: boolean;
        items?: WidgetChecklistItem[];
      };
      const items: WidgetChecklistItem[] = Array.isArray(cfg.items)
        ? cfg.items.map((item, idx) => ({
            id: typeof item?.id === "string" && item.id ? item.id : `chk-${w.id}-${idx}`,
            label: typeof item?.label === "string" ? item.label : "",
            checked: Boolean(item?.checked),
            meta: typeof item?.meta === "string" ? item.meta : undefined,
            uri: typeof item?.uri === "string" ? item.uri : undefined,
          }))
        : [];
      out[w.id] = {
        widget_id: w.id,
        status: "ok",
        title: w.title || t("widget.default.checklist"),
        icon: w.icon || "check",
        spec: {
          kind: "checklist",
          allow_add: cfg.allow_add !== false,
          empty_text: t("widget.checklist.empty"),
          items,
        },
      };
    } else if (w.source_id === "builtin.quick_capture") {
      const cfg = (w.config ?? {}) as {
        placeholder?: string;
        submit_label?: string;
        submit_command?: string;
        hint?: string;
      };
      out[w.id] = {
        widget_id: w.id,
        status: "ok",
        title: w.title || t("widget.action.quickCapture"),
        icon: w.icon || "plus",
        spec: {
          kind: "quick_input",
          placeholder: cfg.placeholder || t("widget.action.quickCapture"),
          submit_label: cfg.submit_label,
          submit_command: cfg.submit_command || "quick_capture",
          hint: cfg.hint,
        },
      };
    } else if (w.source_id === "builtin.quick_actions") {
      out[w.id] = {
        widget_id: w.id,
        status: "ok",
        title: w.title || t("widget.default.quickActions"),
        icon: w.icon || "blocks",
        spec: {
          kind: "actions",
          columns: 2,
          items: [
            { label: t("widget.action.newDoc"), icon: "file-text", command: "new_doc" },
            { label: t("widget.action.newChat"), icon: "message-square", command: "new_chat" },
            { label: t("widget.action.quickCapture"), icon: "plus", command: "quick_capture" },
            { label: t("widget.action.openTables"), icon: "table-2", uri: "fdb://space/tables" },
          ],
        },
      };
    } else if (w.source_id === "builtin.workspace_stats") {
      out[w.id] = {
        widget_id: w.id,
        status: "ok",
        title: w.title || t("widget.default.workspaceStats"),
        icon: w.icon || "brain",
        spec: {
          kind: "stat_grid",
          items: [
            { label: t("nav.pages"), value: String(snapshot.docs.length), uri: "fdb://space/pages" },
            { label: t("nav.tables"), value: String(snapshot.tables.length), uri: "fdb://space/tables" },
            { label: t("nav.agent"), value: String(snapshot.conversations.length), uri: "fdb://space/agent" },
            { label: t("notif.needsYou"), value: String(pendingApprovals.length), uri: "fdb://space/agent" },
          ],
        },
      };
    } else if (w.source_id === "builtin.approvals") {
      out[w.id] = {
        widget_id: w.id,
        status: "ok",
        title: w.title || t("widget.default.approvals"),
        icon: w.icon || "bell",
        uri: "fdb://space/agent",
        spec: {
          kind: "list",
          empty_text: t("notif.empty"),
          items: pendingApprovals.map((a) => ({
            id: `home-approval-${a.id}`,
            title: a.title,
            subtitle: a.tool_name,
            uri: a.conversation_id ? `fdb://space/agent/${a.conversation_id}` : "fdb://space/agent",
            badge: { label: t("notif.needsYou"), tone: "warning" },
          })),
        },
      };
    } else if (key === "calendar_schedule") {
      const calendarSpec = {
        kind: "calendar" as const,
        selected_date: todayIso,
        events: [],
      };
      const agendaListSpec = {
        kind: "list" as const,
        empty_text: t("widget.calendar.noEvents"),
        items: [],
      };
      out[w.id] = {
        widget_id: w.id,
        status: "ok",
        title: w.title || t("widget.plugin.calendarSchedule"),
        icon: w.icon || "calendar",
        uri: "fdb://space/pages",
        spec:
          w.size === "1x1"
            ? calendarSpec
            : {
                kind: "split",
                ratio: 0.45,
                left: agendaListSpec,
                right: calendarSpec,
              },
      };
    } else if (key === "bot_triggers") {
      out[w.id] = {
        widget_id: w.id,
        status: "ok",
        title: w.title || t("widget.plugin.botTriggers"),
        icon: w.icon || "refresh-cw",
        uri: "fdb://space/bots",
        spec: {
          kind: "list",
          empty_text: t("widget.plugin.emptyTriggers"),
          items: [],
        },
      };
    } else if (key === "bot_team_tasks") {
      out[w.id] = {
        widget_id: w.id,
        status: "ok",
        title: w.title || t("widget.plugin.botTeamTasks"),
        icon: w.icon || "users",
        uri: "fdb://space/bots",
        spec: {
          kind: "list",
          empty_text: t("widget.plugin.emptyTeamTasks"),
          items: [],
        },
      };
    } else if (key === "workflow_runs") {
      out[w.id] = {
        widget_id: w.id,
        status: "ok",
        title: w.title || t("widget.plugin.workflowRuns"),
        icon: w.icon || "git-branch",
        uri: "fdb://space/plugins",
        spec: {
          kind: "list",
          empty_text: t("widget.plugin.emptyWorkflows"),
          items: [],
        },
      };
    } else if (key === "project_progress") {
      out[w.id] = {
        widget_id: w.id,
        status: "ok",
        title: w.title || t("widget.plugin.projectProgress"),
        icon: w.icon || "check",
        uri: "fdb://space/tables",
        spec: {
          kind: "progress",
          label: t("widget.plugin.projectProgress"),
          current: 0,
          total: 0,
          variant: "bar",
          caption: t("widget.plugin.projectProgressCaption"),
        },
      };
    } else if (key === "recent_meetings") {
      out[w.id] = {
        widget_id: w.id,
        status: "ok",
        title: w.title || t("widget.plugin.recentMeetings"),
        icon: w.icon || "mic",
        uri: "fdb://space/pages",
        spec: {
          kind: "list",
          empty_text: t("widget.plugin.emptyMeetings"),
          items: [],
        },
      };
    } else if (key === "pinned_memories") {
      out[w.id] = {
        widget_id: w.id,
        status: "ok",
        title: w.title || t("widget.plugin.pinnedMemories"),
        icon: w.icon || "brain",
        uri: "fdb://space/memory",
        spec: {
          kind: "list",
          empty_text: t("widget.plugin.emptyMemories"),
          items: [],
        },
      };
    } else if (key === "team_usage") {
      const role = snapshot.userRole?.toLowerCase();
      const isExplicitlyLocked =
        w.config?.locked === true ||
        (role !== undefined && role !== "" && role !== "owner" && role !== "admin");
      if (isExplicitlyLocked) {
        out[w.id] = {
          widget_id: w.id,
          status: "locked",
          title: w.title || t("widget.plugin.teamUsage"),
          icon: w.icon || "laptop",
          uri: "fdb://space/settings",
          reason: t("widget.plugin.teamUsageLockedReason"),
        };
      } else if (w.size === "1x1") {
        out[w.id] = {
          widget_id: w.id,
          status: "ok",
          title: w.title || t("widget.plugin.teamUsage"),
          icon: w.icon || "laptop",
          uri: "fdb://space/settings",
          spec: {
            kind: "stat",
            value: "0",
            unit: "tokens",
            label: t("widget.plugin.teamUsageCaption"),
          },
        };
      } else {
        out[w.id] = {
          widget_id: w.id,
          status: "ok",
          title: w.title || t("widget.plugin.teamUsage"),
          icon: w.icon || "laptop",
          uri: "fdb://space/settings",
          spec: {
            kind: "chart",
            chart_type: "bar",
            empty_text: t("widget.chart.empty"),
            series: [
              {
                name: t("widget.plugin.teamUsage"),
                data: [
                  { x: "D-4", y: 0 },
                  { x: "D-3", y: 0 },
                  { x: "D-2", y: 0 },
                  { x: "D-1", y: 0 },
                  { x: t("widget.calendar.today"), y: 0 },
                ],
              },
            ],
          },
        };
      }
    } else if (w.source_id.startsWith("table.")) {
      const tableId = String(w.config?.table_id ?? w.source_id.slice(6));
      const tbl = snapshot.tables.find((item) => item.id === tableId);
      const chartType = (w.config?.chart_type as "bar" | "line" | "area" | "donut") ?? "bar";
      if (!tbl) {
        out[w.id] = {
          widget_id: w.id,
          status: "unavailable",
          title: baseTitle,
          icon: "table-2",
          reason: t("widget.state.unavailableDesc"),
        };
      } else {
        const count = tbl.record_count ?? 0;
        out[w.id] = {
          widget_id: w.id,
          status: "ok",
          title: w.title || tbl.name,
          icon: "table-2",
          uri: `fdb://space/tables/${tbl.id}`,
          spec: {
            kind: "chart",
            chart_type: chartType,
            empty_text: t("widget.chart.empty"),
            series: [
              {
                name: tbl.name,
                data:
                  tbl.fields.length > 0
                    ? tbl.fields.slice(0, 5).map((f, idx) => ({
                        x: f.name,
                        y: Math.max(1, count - idx),
                      }))
                    : [{ x: tbl.name, y: count }],
              },
            ],
          },
        };
      }
    } else {
      out[w.id] = {
        widget_id: w.id,
        status: "unavailable",
        title: baseTitle,
        icon: w.icon || "blocks",
        reason: t("widget.state.unavailableDesc"),
      };
    }
  }
  return out;
}

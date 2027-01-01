/**
 * Unified `core.workspace` creation options API (`/api/v1/spaces/{space_id}/workspace/create-options`)
 * with graceful 404 / offline fallback to built-in node types & 4 starter page templates.
 */
import type { ToneIconName } from "../ui";
import { isToneIconName } from "../ui/ToneIcon";
import type { PluginItem } from "./types";

export type WorkspaceCreateNodeGroup = "core" | "extension";
export type WorkspaceCreateMode = "instant_page" | "instant_table" | "upload_file" | "plugin_resource";

export interface WorkspaceCreateNodeOption {
  provider_plugin: string;
  node_kind: string;
  group: WorkspaceCreateNodeGroup;
  create_mode: WorkspaceCreateMode;
  title_zh: string;
  title_en: string;
  description_zh: string;
  description_en: string;
  icon: string;
  supports_children: boolean;
}

export interface WorkspacePageTemplate {
  id: string;
  icon: string;
  title_zh: string;
  title_en: string;
  description_zh: string;
  description_en: string;
  suggested_title_zh: string;
  suggested_title_en: string;
  content_markdown: string;
}

export interface WorkspaceCreateOptionsResponse {
  node_types: WorkspaceCreateNodeOption[];
  page_templates: WorkspacePageTemplate[];
}

export interface WorkspaceCreateApiRequestFn {
  <T>(method: string, path: string, body?: unknown, opts?: { signal?: AbortSignal }): Promise<T>;
}

export interface WorkspaceCreateOptionsFallbackInput {
  plugins?: readonly PluginItem[];
  enabledPluginIds?: readonly string[];
  signal?: AbortSignal;
}

const ICON_ALIAS_MAP: Readonly<Record<string, ToneIconName>> = {
  page: "file-text", doc: "file-text", document: "file-text", table: "table-2",
  decision: "git-branch", scale: "compass", whiteboard: "palette",
  audio: "mic", meeting: "mic", photo: "image", video: "layers",
};

export function resolveWorkspaceCreateIcon(
  rawIcon: string | null | undefined,
  fallback: ToneIconName = "file-text",
): ToneIconName {
  const cleaned = (rawIcon ?? "").trim().toLowerCase().replace(/^(?:tone:|icon:)/, "");
  if (!cleaned) return fallback;
  if (isToneIconName(cleaned)) return cleaned;
  return ICON_ALIAS_MAP[cleaned] ?? fallback;
}

export function isWorkspaceResourcePlugin(plugin: PluginItem): boolean {
  return (
    plugin.enabled &&
    plugin.id !== "core.tables" &&
    plugin.id !== "core.workspace" &&
    (plugin.id.startsWith("ext.") || plugin.category === "knowledge" || plugin.category === "workspace_resource")
  );
}

export function iconForResourcePlugin(plugin: PluginItem): ToneIconName {
  const id = `${plugin.id} ${plugin.module_id ?? ""}`.toLowerCase();
  if (id.includes("photo") || id.includes("image")) return "image";
  if (id.includes("audio") || id.includes("meeting")) return "mic";
  if (id.includes("calendar")) return "calendar";
  if (id.includes("video")) return "layers";
  if (id.includes("board") || id.includes("whiteboard")) return "palette";
  return "blocks";
}

export const DEFAULT_WORKSPACE_PAGE_TEMPLATES: readonly WorkspacePageTemplate[] = [
  {
    id: "meeting-notes",
    icon: "calendar",
    title_zh: "会议纪要",
    title_en: "Meeting Notes",
    description_zh: "参会人、议程讨论、核心结论与跟进待办",
    description_en: "Attendees, agenda, decisions, and action items",
    suggested_title_zh: "会议纪要",
    suggested_title_en: "Meeting Notes",
    content_markdown: "## 会议纪要\n\n- 时间：\n- 参会人：\n\n### 讨论议程\n\n1. \n\n### 核心结论\n\n> [!NOTE]\n> 在此记录本次会议达成的关键决策。\n\n### 跟进待办\n\n- [ ] 明确负责人与截止时间",
  },
  {
    id: "project-spec",
    icon: "file-text",
    title_zh: "项目规格",
    title_en: "Project Spec",
    description_zh: "背景目标、方案边界、里程碑与风险清单",
    description_en: "Context, goals, architecture, milestones, and risks",
    suggested_title_zh: "项目规格",
    suggested_title_en: "Project Spec",
    content_markdown: "## 背景与目标\n\n简述本次项目的核心问题、目标用户与衡量指标。\n\n## 范围与方案\n\n- 核心能力：\n- 非目标边界：\n\n## 里程碑\n\n| 阶段 | 目标 | 负责人 | 截止日期 |\n| --- | --- | --- | --- |\n| M1 | 方案评审 | | |\n| M2 | 开发联调 | | |\n\n## 风险与应对\n\n- ",
  },
  {
    id: "weekly-review",
    icon: "target",
    title_zh: "周报复盘",
    title_en: "Weekly Review",
    description_zh: "本周进展、关键指标、阻塞问题与下周计划",
    description_en: "Wins, key metrics, blockers, and next week plan",
    suggested_title_zh: "周报复盘",
    suggested_title_en: "Weekly Review",
    content_markdown: "## 本周进展\n\n- \n\n## 关键指标与复盘\n\n- 做得好的地方：\n- 需要改进的地方：\n\n## 阻塞与待协调\n\n- \n\n## 下周计划\n\n- [ ] ",
  },
  {
    id: "decision-log",
    icon: "git-branch",
    title_zh: "决策记录",
    title_en: "Decision Log",
    description_zh: "背景语境、备选方案对比、最终决策与后续影响",
    description_en: "Context, alternatives considered, final decision, and consequences",
    suggested_title_zh: "决策记录",
    suggested_title_en: "Decision Log",
    content_markdown: "## 背景与问题\n\n说明触发本次决策的业务或架构上下文。\n\n## 备选方案\n\n- 方案 A：\n- 方案 B：\n\n## 最终决策\n\n> [!NOTE]\n> 明确记录选定方案及其核心取舍依据。\n\n## 影响与后续动作\n\n- [ ] 同步相关协作者并落地验证",
  },
];

function isPluginEnabledInFallback(
  pluginId: string,
  plugins?: readonly PluginItem[],
  enabledPluginIds?: readonly string[],
): boolean {
  if (plugins && plugins.length > 0) {
    const found = plugins.find((p) => p.id === pluginId || `core.${p.module_id ?? ""}` === pluginId);
    if (found !== undefined) return found.enabled;
  }
  if (enabledPluginIds && enabledPluginIds.length > 0) {
    return enabledPluginIds.includes(pluginId);
  }
  return true;
}

export function buildDefaultWorkspaceCreateOptions(
  opts?: Omit<WorkspaceCreateOptionsFallbackInput, "signal">,
): WorkspaceCreateOptionsResponse {
  const plugins = opts?.plugins ?? [];
  const enabledIds = opts?.enabledPluginIds;
  const workspaceOn = isPluginEnabledInFallback("core.workspace", plugins, enabledIds);
  const tablesOn = isPluginEnabledInFallback("core.tables", plugins, enabledIds);
  const node_types: WorkspaceCreateNodeOption[] = [];

  if (workspaceOn) {
    node_types.push({
      provider_plugin: "core.workspace", node_kind: "page", group: "core", create_mode: "instant_page",
      title_zh: "新建文档", title_en: "New Page",
      description_zh: "撰写块级文档、笔记与嵌入式内容", description_en: "Block notes, specs, and live embeds",
      icon: "file-text", supports_children: true,
    });
  }
  if (tablesOn) {
    node_types.push({
      provider_plugin: "core.tables", node_kind: "table", group: "core", create_mode: "instant_table",
      title_zh: "新建多维表", title_en: "New Table",
      description_zh: "网格、看板、画廊与日历多视图数据表", description_en: "Grid, kanban, gallery, and calendar views",
      icon: "table-2", supports_children: true,
    });
  }
  if (workspaceOn) {
    node_types.push({
      provider_plugin: "core.workspace", node_kind: "file", group: "core", create_mode: "upload_file",
      title_zh: "上传文件", title_en: "Upload File",
      description_zh: "导入 PDF、图片或资料并挂入知识树", description_en: "Import PDFs, images, or docs into the tree",
      icon: "upload", supports_children: false,
    });
  }
  for (const plugin of plugins) {
    if (!isWorkspaceResourcePlugin(plugin)) continue;
    const rawKind = (plugin.module_id || plugin.id.replace(/^ext\./, "") || "resource").trim().toLowerCase();
    node_types.push({
      provider_plugin: plugin.id, node_kind: rawKind, group: "extension", create_mode: "plugin_resource",
      title_zh: plugin.name || rawKind, title_en: plugin.name || rawKind,
      description_zh: plugin.description || "", description_en: plugin.description || "",
      icon: iconForResourcePlugin(plugin), supports_children: true,
    });
  }
  return { node_types, page_templates: DEFAULT_WORKSPACE_PAGE_TEMPLATES.map((tpl) => ({ ...tpl })) };
}

export function testIdForCreateOption(option: WorkspaceCreateNodeOption): string {
  switch (option.create_mode) {
    case "instant_page": return "workspace-create-page";
    case "instant_table": return "workspace-create-table";
    case "upload_file": return "workspace-create-file";
    case "plugin_resource": return `workspace-create-plugin-${option.provider_plugin}`;
  }
}

export function formatChildExtensionLabel(option: WorkspaceCreateNodeOption, isEn: boolean): string {
  const raw = (isEn ? option.title_en : option.title_zh).trim() || option.node_kind;
  if (isEn) return /^new\s+/i.test(raw) ? raw : `New ${raw}`;
  return raw.startsWith("新建") ? raw : `新建子${raw}`;
}

export function createWorkspaceCreateApi(request: WorkspaceCreateApiRequestFn) {
  return {
    getWorkspaceCreateOptions: async (
      spaceId: string,
      opts?: WorkspaceCreateOptionsFallbackInput,
    ): Promise<WorkspaceCreateOptionsResponse> => {
      try {
        const raw = await request<Partial<WorkspaceCreateOptionsResponse>>(
          "GET",
          `/api/v1/spaces/${encodeURIComponent(spaceId)}/workspace/create-options`,
          undefined,
          opts?.signal ? { signal: opts.signal } : undefined,
        );
        const fallback = buildDefaultWorkspaceCreateOptions(opts);
        return {
          node_types: Array.isArray(raw?.node_types) ? raw.node_types : fallback.node_types,
          page_templates:
            Array.isArray(raw?.page_templates) && raw.page_templates.length > 0
              ? raw.page_templates
              : fallback.page_templates,
        };
      } catch {
        return buildDefaultWorkspaceCreateOptions(opts);
      }
    },
  };
}

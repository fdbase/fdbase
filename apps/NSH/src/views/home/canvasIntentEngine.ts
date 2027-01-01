/**
 * canvasIntentEngine — Pure, high-cohesion intent & slash-command engine
 * for the Home Command Bar (ADR-0004).
 *
 * Responsibilities:
 * - Slash command catalog & fuzzy filtering (`SLASH_COMMANDS`, `filterSlashCommands`)
 * - Real-time prompt routing classification (`classifyPromptMode`)
 * - Bilingual (zh-CN / en) natural-language & slash canvas layout parser (`detectCanvasIntent`)
 *   supporting reset, appearance, chart type, resize, rename, density, auto-compact,
 *   move, add, and remove without any UI coupling.
 */
import { resolvedLocale, t } from "../../lib/i18n";
import type {
  CanvasLayout,
  CanvasSourcesResponse,
  CanvasWidgetItem,
  CanvasWidgetSourceItem,
  WidgetDensity,
  WidgetSize,
  WidgetSurface,
} from "../../lib/types";
import type { ToneIconName } from "../../ui";
import {
  createDefaultHomeLayout,
  findNextFreeSlot,
  moveWidgetToCell,
  packGrid,
  resizeWidget,
} from "./defaults";

export type HomeTemplateId = "overview" | "focus" | "knowledge";

export type CanvasActionKind =
  | "toggle_edit"
  | "open_gallery"
  | "undo"
  | "new_canvas"
  | "apply_template";

export type CanvasIntentResult =
  | {
      kind: "layout";
      nextLayout: CanvasLayout;
      toastMessage: string;
    }
  | {
      kind: "action";
      action: CanvasActionKind;
      templateId?: HomeTemplateId;
      toastMessage?: string;
    };

export type PromptMode = "slash" | "canvas" | "ai";

export interface SlashCommandSpec {
  command: string;
  aliases?: readonly string[];
  icon: ToneIconName;
  labelZh: string;
  labelEn: string;
  descZh: string;
  descEn: string;
}

export const SLASH_COMMANDS: readonly SlashCommandSpec[] = [
  {
    command: "/edit",
    aliases: ["layout", "编辑"],
    icon: "sliders-horizontal",
    labelZh: "编辑布局",
    labelEn: "Edit layout",
    descZh: "进入或退出桌面卡片编辑模式",
    descEn: "Toggle desktop widget edit mode",
  },
  {
    command: "/add",
    aliases: ["widget", "gallery", "添加", "组件"],
    icon: "plus",
    labelZh: "打开组件库",
    labelEn: "Open widget gallery",
    descZh: "浏览并添加内置、多维表或插件小组件",
    descEn: "Browse and add builtin, table, or plugin widgets",
  },
  {
    command: "/compact",
    aliases: ["tidy", "pack", "整理", "紧致"],
    icon: "minimize-2",
    labelZh: "自动紧致排版",
    labelEn: "Compact layout",
    descZh: "消除网格空隙，紧凑重排当前桌面卡片",
    descEn: "Eliminate grid gaps and pack widgets tightly",
  },
  {
    command: "/undo",
    aliases: ["撤销"],
    icon: "undo-2",
    labelZh: "撤销上次布局",
    labelEn: "Undo layout",
    descZh: "回退到上一次桌面编排状态",
    descEn: "Revert to the previous canvas layout",
  },
  {
    command: "/reset",
    aliases: ["default", "重置", "恢复"],
    icon: "rotate-ccw",
    labelZh: "恢复默认桌面",
    labelEn: "Reset home",
    descZh: "将当前画布重置为官方推荐布局",
    descEn: "Restore the default workspace home layout",
  },
  {
    command: "/focus",
    aliases: ["专注"],
    icon: "target",
    labelZh: "专注模式模板",
    labelEn: "Focus template",
    descZh: "切换为日程、待办与倒计时的低干扰桌面",
    descEn: "Switch to a distraction-free focus layout",
  },
  {
    command: "/knowledge",
    aliases: ["kb", "知识", "驾驶舱"],
    icon: "book-open",
    labelZh: "知识驾驶舱模板",
    labelEn: "Knowledge cockpit",
    descZh: "切换为文档、记忆、多维表与指标的知识桌面",
    descEn: "Switch to a docs, memory, and tables cockpit",
  },
  {
    command: "/new-page",
    aliases: ["newpage", "page", "新建"],
    icon: "layout-dashboard",
    labelZh: "新建桌面页",
    labelEn: "New home page",
    descZh: "在当前空间创建一个新的桌面画布页",
    descEn: "Create an additional home canvas page",
  },
] as const;

function isZhLocale(): boolean {
  return resolvedLocale() === "zh-CN";
}

/** Filters slash commands by command token, alias, or bilingual label/description. */
export function filterSlashCommands(query: string): SlashCommandSpec[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed || trimmed === "/") {
    return [...SLASH_COMMANDS];
  }
  const hasSlashPrefix = trimmed.startsWith("/");
  const needle = hasSlashPrefix ? trimmed.slice(1) : trimmed;
  if (!needle) return [...SLASH_COMMANDS];

  const isAsciiToken = /^[a-z0-9-]+$/.test(needle);

  return SLASH_COMMANDS.filter((spec) => {
    const cmdNoSlash = spec.command.slice(1).toLowerCase();
    if (cmdNoSlash.startsWith(needle)) {
      return true;
    }
    if (spec.aliases?.some((a) => a.toLowerCase().startsWith(needle))) {
      return true;
    }
    if (hasSlashPrefix && isAsciiToken) {
      return false;
    }
    return (
      cmdNoSlash.includes(needle) ||
      Boolean(spec.aliases?.some((a) => a.toLowerCase().includes(needle))) ||
      spec.labelZh.toLowerCase().includes(needle) ||
      spec.labelEn.toLowerCase().includes(needle) ||
      spec.descZh.toLowerCase().includes(needle) ||
      spec.descEn.toLowerCase().includes(needle)
    );
  });
}

/**
 * Tightly compacts widgets in reading order (y asc, x asc) using first-fit
 * placement so both vertical and horizontal holes collapse deterministically.
 */
export function compactGridLayout(
  widgets: readonly CanvasWidgetItem[],
  columns = 4,
): CanvasWidgetItem[] {
  const safeCols = Math.max(1, Math.floor(columns));
  const ordered = [...widgets].sort((a, b) => (a.y !== b.y ? a.y - b.y : a.x - b.x));
  const placed: CanvasWidgetItem[] = [];
  for (const item of ordered) {
    const slot = findNextFreeSlot(placed, item.size, safeCols);
    placed.push({ ...item, x: slot.x, y: slot.y });
  }
  return placed;
}

const WIDGET_KEYWORD_RULES: readonly { pattern: RegExp; matchSource: (sourceId: string) => boolean }[] = [
  { pattern: /倒计时|countdown/i, matchSource: (s) => s.includes("countdown") },
  { pattern: /待办|清单|checklist/i, matchSource: (s) => s.includes("checklist") },
  { pattern: /日程|日历|calendar/i, matchSource: (s) => s.includes("calendar") },
  { pattern: /对话|聊天|会话|recent[\s_-]*chats?|chat/i, matchSource: (s) => s.includes("recent_chats") },
  { pattern: /最近文档|文档|docs?/i, matchSource: (s) => s.includes("recent_docs") },
  { pattern: /多维表|数据表|台账|tables?/i, matchSource: (s) => s.includes("tables") || s.startsWith("table.") },
  { pattern: /快捷操作|快捷|quick[\s_-]*actions?/i, matchSource: (s) => s.includes("quick_actions") },
  { pattern: /空间指标|指标|统计|stats?/i, matchSource: (s) => s.includes("workspace_stats") },
  { pattern: /审批|approvals?/i, matchSource: (s) => s.includes("approvals") },
  { pattern: /触发器|机器人|bots?|triggers?/i, matchSource: (s) => s.includes("bot_triggers") || s.includes("bot_") },
  { pattern: /记忆|memor(?:y|ies)/i, matchSource: (s) => s.includes("pinned_memories") || s.includes("memory") },
  { pattern: /工作流|workflows?/i, matchSource: (s) => s.includes("workflow") },
  { pattern: /项目进度|项目|projects?/i, matchSource: (s) => s.includes("project") },
  { pattern: /会议|meetings?/i, matchSource: (s) => s.includes("meeting") },
  { pattern: /团队用量|用量|usage/i, matchSource: (s) => s.includes("usage") },
];

function findTargetWidget(
  text: string,
  widgets: readonly CanvasWidgetItem[],
): CanvasWidgetItem | null {
  const lower = text.toLowerCase();
  const byTitle = widgets.find((w) => {
    const title = (w.title || "").trim().toLowerCase();
    return Boolean(title) && lower.includes(title);
  });
  if (byTitle) return byTitle;

  for (const rule of WIDGET_KEYWORD_RULES) {
    if (rule.pattern.test(text)) {
      const matched = widgets.find((w) => rule.matchSource(w.source_id));
      if (matched) return matched;
    }
  }
  return null;
}

function findMatchingSource(
  text: string,
  sources: CanvasSourcesResponse,
): CanvasWidgetSourceItem | null {
  const lower = text.toLowerCase();
  const allSources = [...sources.builtins, ...sources.tables, ...sources.plugins];
  const byTitle = allSources.find((src) => {
    const title = src.title.trim().toLowerCase();
    return Boolean(title) && lower.includes(title);
  });
  if (byTitle) return byTitle;

  for (const rule of WIDGET_KEYWORD_RULES) {
    if (rule.pattern.test(text)) {
      const matched = allSources.find((src) => rule.matchSource(src.source_id));
      if (matched) return matched;
    }
  }
  return null;
}

function stripOuterQuotes(raw: string): string {
  return raw
    .trim()
    .replace(/^[「『“"'`【]+/, "")
    .replace(/[」』”"'`】]+$/, "")
    .trim();
}

function parseSlashIntent(
  text: string,
  layout: CanvasLayout,
): CanvasIntentResult | null {
  const token = text.split(/\s+/)[0]?.toLowerCase() ?? "";
  const zh = isZhLocale();
  const cols = layout.columns ?? 4;

  switch (token) {
    case "/edit":
      return { kind: "action", action: "toggle_edit" };
    case "/add":
      return { kind: "action", action: "open_gallery" };
    case "/compact":
      return {
        kind: "layout",
        nextLayout: {
          ...layout,
          widgets: compactGridLayout(layout.widgets, cols),
        },
        toastMessage: zh ? "已自动紧致整理桌面布局" : "Compacted home layout",
      };
    case "/undo":
      return { kind: "action", action: "undo" };
    case "/reset":
      return {
        kind: "layout",
        nextLayout: createDefaultHomeLayout(),
        toastMessage: t("home.canvasIntentReset"),
      };
    case "/focus":
      return {
        kind: "action",
        action: "apply_template",
        templateId: "focus",
        toastMessage: zh ? "已切换至「专注模式」模板" : "Switched to Focus template",
      };
    case "/knowledge":
      return {
        kind: "action",
        action: "apply_template",
        templateId: "knowledge",
        toastMessage: zh ? "已切换至「知识驾驶舱」模板" : "Switched to Knowledge template",
      };
    case "/new-page":
      return { kind: "action", action: "new_canvas" };
    default:
      return null;
  }
}

/** Classifies the user's live input into slash command, canvas arrangement, or AI prompt. */
export function classifyPromptMode(
  raw: string,
  layout: CanvasLayout,
  sources: CanvasSourcesResponse,
): PromptMode {
  const text = raw.trim();
  if (!text) return "ai";
  if (text.startsWith("/")) return "slash";
  return detectCanvasIntent(text, layout, sources) ? "canvas" : "ai";
}

/**
 * Parses slash commands and bilingual natural-language canvas arrangement intents.
 * Returns `null` when the input should be routed to the AI Agent.
 */
export function detectCanvasIntent(
  raw: string,
  layout: CanvasLayout,
  sources: CanvasSourcesResponse,
): CanvasIntentResult | null {
  const text = raw.trim();
  if (!text) return null;

  if (text.startsWith("/")) {
    return parseSlashIntent(text, layout);
  }

  const zh = isZhLocale();
  const cols = layout.columns ?? 4;

  // 1. Reset intent
  if (/恢复默认|重置主页|重置桌面|reset\s+(home|layout|canvas)/i.test(text)) {
    return {
      kind: "layout",
      nextLayout: createDefaultHomeLayout(),
      toastMessage: t("home.canvasIntentReset"),
    };
  }

  // 2. Auto-compact / tidy layout intent
  if (
    /整理.*?(桌面|布局|卡片|画布)|紧致.*?(排版|布局)|自动.*?(排版|整理)|紧凑排布|compact\s+(layout|grid|canvas|home)|tidy\s+(layout|grid|home)|auto[- ]?arrange/i.test(
      text,
    )
  ) {
    return {
      kind: "layout",
      nextLayout: {
        ...layout,
        widgets: compactGridLayout(layout.widgets, cols),
      },
      toastMessage: zh ? "已自动紧致整理桌面布局" : "Compacted home layout",
    };
  }

  // 3. Rename card intent (e.g. "把倒计时改名为发版冲刺" / "rename countdown to Launch Sprint")
  const zhRenameMatch =
    /^(?:请)?(?:把|将)?(.+?)(?:改名为|改名叫作|改名叫|重命名为|命名为|标题改为|名称改为)\s*(.+)$/.exec(
      text,
    );
  const enRenameMatch =
    /^rename\s+(.+?)\s+(?:to|as)\s+(.+)$/i.exec(text);
  const renameMatch = zhRenameMatch ?? enRenameMatch;
  if (renameMatch) {
    const targetPhrase = renameMatch[1].trim();
    const nextTitle = stripOuterQuotes(renameMatch[2]);
    if (nextTitle) {
      const targetWidget = findTargetWidget(targetPhrase, layout.widgets);
      if (targetWidget) {
        return {
          kind: "layout",
          nextLayout: {
            ...layout,
            widgets: layout.widgets.map((w) =>
              w.id === targetWidget.id ? { ...w, title: nextTitle } : w,
            ),
          },
          toastMessage: zh
            ? `已将「${targetWidget.title || targetWidget.source_id}」重命名为「${nextTitle}」`
            : `Renamed "${targetWidget.title || targetWidget.source_id}" to "${nextTitle}"`,
        };
      }
    }
  }

  // 4. Compact / comfortable density toggle intent
  const isCompactDensity = /紧凑|compact/i.test(text);
  const isComfortableDensity = /舒适|宽松|常规密度|comfortable/i.test(text);
  if (
    (isCompactDensity || isComfortableDensity) &&
    /模式|密度|切换|改|设|全部|所有|density|mode|switch|make|set|all/i.test(text)
  ) {
    const nextDensity: WidgetDensity = isCompactDensity ? "compact" : "comfortable";
    const applyAll = /全部|所有|全局|所有卡片|all|every/i.test(text);
    const targetWidget = applyAll ? null : findTargetWidget(text, layout.widgets);

    if (applyAll || !targetWidget) {
      return {
        kind: "layout",
        nextLayout: {
          ...layout,
          widgets: layout.widgets.map((w) => ({
            ...w,
            appearance: { ...w.appearance, density: nextDensity },
          })),
        },
        toastMessage: zh
          ? `已将全部卡片切换为${nextDensity === "compact" ? "紧凑" : "舒适"}密度`
          : `Switched all widgets to ${nextDensity} density`,
      };
    }

    return {
      kind: "layout",
      nextLayout: {
        ...layout,
        widgets: layout.widgets.map((w) =>
          w.id === targetWidget.id
            ? { ...w, appearance: { ...w.appearance, density: nextDensity } }
            : w,
        ),
      },
      toastMessage: zh
        ? `已将「${targetWidget.title || targetWidget.source_id}」切换为${
            nextDensity === "compact" ? "紧凑" : "舒适"
          }密度`
        : `Switched "${targetWidget.title || targetWidget.source_id}" to ${nextDensity} density`,
    };
  }

  // 5. Surface / theme flip intent (e.g. "把倒计时改为普通底色" / "make countdown inverted")
  if (/普通底色|浅色底|默认底色|反色|深色底|inverted|default\s+surface/i.test(text)) {
    const nextSurface: WidgetSurface = /反色|深色底|inverted/i.test(text)
      ? "inverted"
      : "default";
    const targetWidget = findTargetWidget(text, layout.widgets);
    if (targetWidget) {
      return {
        kind: "layout",
        nextLayout: {
          ...layout,
          widgets: layout.widgets.map((w) =>
            w.id === targetWidget.id
              ? { ...w, appearance: { ...w.appearance, surface: nextSurface } }
              : w,
          ),
        },
        toastMessage: zh
          ? `已更新「${targetWidget.title || targetWidget.source_id}」外观`
          : `Updated "${targetWidget.title || targetWidget.source_id}" appearance`,
      };
    }
  }

  // 6. Chart type switch intent (e.g. "把交付台账改成折线图")
  const chartKind: "line" | "bar" | "area" | "donut" | null = /折线图|line\s*chart/i.test(text)
    ? "line"
    : /柱状图|条形图|bar\s*chart/i.test(text)
      ? "bar"
      : /面积图|area\s*chart/i.test(text)
        ? "area"
        : /环形图|饼图|donut|pie/i.test(text)
          ? "donut"
          : null;
  if (chartKind && /改|换|切|变|turn|switch|change/i.test(text)) {
    const targetWidget =
      findTargetWidget(text, layout.widgets) ??
      layout.widgets.find((w) => w.source_id.startsWith("table.")) ??
      null;
    if (targetWidget) {
      return {
        kind: "layout",
        nextLayout: {
          ...layout,
          widgets: layout.widgets.map((w) =>
            w.id === targetWidget.id
              ? { ...w, config: { ...(w.config ?? {}), chart_type: chartKind } }
              : w,
          ),
        },
        toastMessage: zh
          ? `已切换「${targetWidget.title || targetWidget.source_id}」图表样式`
          : `Updated chart style for "${targetWidget.title || targetWidget.source_id}"`,
      };
    }
  }

  // 7. Resize intent (e.g. "把日程改成 2x2" / "resize countdown to 2x1")
  const sizeMatch = /(1[x×]1|2[x×]1|1[x×]2|2[x×]2|4[x×]1|4[x×]2)/i.exec(text);
  if (sizeMatch && /调|改|变|放|缩|设|切|resize|size|make|set|change/i.test(text)) {
    const nextSize = sizeMatch[1].toLowerCase().replace("×", "x") as WidgetSize;
    const targetWidget = findTargetWidget(text, layout.widgets) ?? layout.widgets[0];
    if (targetWidget) {
      return {
        kind: "layout",
        nextLayout: {
          ...layout,
          widgets: resizeWidget(layout.widgets, targetWidget.id, nextSize, cols),
        },
        toastMessage: t("home.canvasIntentResized", {
          title: targetWidget.title || targetWidget.source_id,
          size: nextSize,
        }),
      };
    }
  }

  // 8. Move intent (e.g. "把倒计时放到右上角" / "move countdown to top right")
  if (/放到|移到|移动|挪到|move\s+/i.test(text)) {
    const targetWidget = findTargetWidget(text, layout.widgets);
    if (targetWidget) {
      let tx = 0;
      let ty = 0;
      if (/右上|top\s*right/i.test(text)) {
        tx = Math.max(0, cols - 1);
        ty = 0;
      } else if (/左上|top\s*left/i.test(text)) {
        tx = 0;
        ty = 0;
      } else if (/右下|bottom\s*right/i.test(text)) {
        tx = Math.max(0, cols - 1);
        ty = 2;
      } else if (/左下|bottom\s*left/i.test(text)) {
        tx = 0;
        ty = 2;
      }
      return {
        kind: "layout",
        nextLayout: {
          ...layout,
          widgets: moveWidgetToCell(layout.widgets, targetWidget.id, tx, ty, cols),
        },
        toastMessage: t("home.canvasIntentMoved", {
          title: targetWidget.title || targetWidget.source_id,
        }),
      };
    }
  }

  // 9. Remove intent
  if (/移除|删掉|删除|隐藏|去掉|remove\s+|delete\s+|hide\s+/i.test(text)) {
    const targetWidget = findTargetWidget(text, layout.widgets);
    if (targetWidget) {
      return {
        kind: "layout",
        nextLayout: {
          ...layout,
          widgets: packGrid(
            layout.widgets.filter((w) => w.id !== targetWidget.id),
            cols,
          ),
        },
        toastMessage: t("home.canvasIntentRemoved", {
          title: targetWidget.title || targetWidget.source_id,
        }),
      };
    }
  }

  // 10. Add intent
  if (/添加|加上|新增|加一个|增加|add\s+/i.test(text)) {
    const matched = findMatchingSource(text, sources);
    if (matched) {
      const slot = findNextFreeSlot(layout.widgets, matched.default_size, cols);
      const added: CanvasWidgetItem = {
        id: `w-${Date.now().toString(36)}`,
        source_id: matched.source_id,
        title: matched.title,
        icon: matched.icon,
        size: matched.default_size,
        supported_sizes: matched.supported_sizes,
        x: slot.x,
        y: slot.y,
        appearance: matched.default_appearance ?? { surface: "default" },
        uri: matched.uri,
        config: matched.default_config ? { ...matched.default_config } : undefined,
      };
      return {
        kind: "layout",
        nextLayout: {
          ...layout,
          widgets: packGrid([...layout.widgets, added], cols),
        },
        toastMessage: t("home.canvasIntentAdded", { title: matched.title }),
      };
    }
  }

  return null;
}

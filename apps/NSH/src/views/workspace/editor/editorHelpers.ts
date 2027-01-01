/**
 * Pure domain helpers and ProseMirror command runners for the NSH Document Editor.
 * Covers `/` slash commands, selection bubble formatting state, `[[` WikiLink detection/filtering,
 * top-bar breadcrumbs, outline heading positions, `fdb-embed` / Mermaid / LaTeX / image directive
 * extraction, paste file formatting, line diffs, and top-level block operations.
 */
import {
  chain,
  command,
  deleteRange,
  insertContent,
  insertContentAt,
  insertTable,
  type RichEditorSelection,
  type RichEditorSession,
  type RichNodeJSON,
  type RichRange,
  setBlockType,
  setNode,
  setTextSelection,
} from "nsh/base";
import type { KbNode } from "../../../lib/types";
import type { ToneIconName } from "../../../ui";
import { editorCopy, type EditorCopy } from "./editorI18n";

/* ── Slash Command Definitions ────────────────────────────────────────── */

export type SlashCommandId =
  | "h1"
  | "h2"
  | "h3"
  | "bullet"
  | "ordered"
  | "task"
  | "quote"
  | "callout"
  | "toggle"
  | "code"
  | "math"
  | "mermaid"
  | "divider"
  | "table"
  | "embed-table"
  | "embed";

export interface SlashCommandDef {
  id: SlashCommandId;
  icon: ToneIconName;
  titleKey: keyof EditorCopy;
  descKey: keyof EditorCopy;
  keywords: readonly string[];
}

export const SLASH_COMMANDS: readonly SlashCommandDef[] = [
  {
    id: "h1",
    icon: "heading-1",
    titleKey: "cmdH1",
    descKey: "cmdH1Desc",
    keywords: ["h1", "heading1", "title", "标题1", "一级标题", "大标题"],
  },
  {
    id: "h2",
    icon: "heading-2",
    titleKey: "cmdH2",
    descKey: "cmdH2Desc",
    keywords: ["h2", "heading2", "subtitle", "标题2", "二级标题"],
  },
  {
    id: "h3",
    icon: "heading-3",
    titleKey: "cmdH3",
    descKey: "cmdH3Desc",
    keywords: ["h3", "heading3", "标题3", "三级标题"],
  },
  {
    id: "bullet",
    icon: "list",
    titleKey: "cmdBullet",
    descKey: "cmdBulletDesc",
    keywords: ["ul", "bullet", "list", "unordered", "无序列表", "列表", "项目符号"],
  },
  {
    id: "ordered",
    icon: "list-ordered",
    titleKey: "cmdOrdered",
    descKey: "cmdOrderedDesc",
    keywords: ["ol", "ordered", "number", "numbered", "有序列表", "编号"],
  },
  {
    id: "task",
    icon: "check-square",
    titleKey: "cmdTask",
    descKey: "cmdTaskDesc",
    keywords: ["todo", "task", "checkbox", "check", "待办", "清单", "任务"],
  },
  {
    id: "quote",
    icon: "quote",
    titleKey: "cmdQuote",
    descKey: "cmdQuoteDesc",
    keywords: ["quote", "blockquote", "引用", "摘录"],
  },
  {
    id: "callout",
    icon: "alert-circle",
    titleKey: "cmdCallout",
    descKey: "cmdCalloutDesc",
    keywords: ["callout", "note", "tip", "alert", "warning", "提示框", "提示", "注意"],
  },
  {
    id: "toggle",
    icon: "chevron-right",
    titleKey: "cmdToggle",
    descKey: "cmdToggleDesc",
    keywords: ["toggle", "details", "collapse", "accordion", "折叠", "折叠块", "展开"],
  },
  {
    id: "code",
    icon: "code",
    titleKey: "cmdCode",
    descKey: "cmdCodeDesc",
    keywords: ["code", "codeblock", "fence", "snippet", "代码块", "代码"],
  },
  {
    id: "math",
    icon: "sigma",
    titleKey: "cmdMath",
    descKey: "cmdMathDesc",
    keywords: ["math", "latex", "katex", "equation", "formula", "数学", "公式"],
  },
  {
    id: "mermaid",
    icon: "workflow",
    titleKey: "cmdMermaid",
    descKey: "cmdMermaidDesc",
    keywords: ["mermaid", "diagram", "flowchart", "chart", "graph", "流程图", "时序图", "图表"],
  },
  {
    id: "divider",
    icon: "minus",
    titleKey: "cmdDivider",
    descKey: "cmdDividerDesc",
    keywords: ["hr", "divider", "rule", "line", "separator", "分割线", "分隔线"],
  },
  {
    id: "table",
    icon: "columns",
    titleKey: "cmdTable",
    descKey: "cmdTableDesc",
    keywords: ["table", "grid", "markdown", "表格", "制表"],
  },
  {
    id: "embed-table",
    icon: "table-2",
    titleKey: "cmdEmbedTable",
    descKey: "cmdEmbedTableDesc",
    keywords: ["embed", "fdb", "fdb-embed", "database", "多维表", "嵌入", "嵌入多维表"],
  },
  {
    id: "embed",
    icon: "layers",
    titleKey: "cmdEmbedLive",
    descKey: "cmdEmbedLiveDesc",
    keywords: ["embed", "live", "card", "fdb-embed", "file", "calendar", "meeting", "实时嵌入", "嵌入卡片"],
  },
] as const;

export function filterSlashCommands(query: string, copy: EditorCopy = editorCopy()): SlashCommandDef[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...SLASH_COMMANDS];

  const scored: { cmd: SlashCommandDef; score: number }[] = [];
  for (const cmd of SLASH_COMMANDS) {
    const title = copy[cmd.titleKey].toLowerCase();
    const desc = copy[cmd.descKey].toLowerCase();
    const id = cmd.id.toLowerCase();
    let score = 0;

    if (id === q || title === q) {
      score = 100;
    } else if (id.startsWith(q) || title.startsWith(q) || cmd.keywords.some((kw) => kw.startsWith(q))) {
      score = 70;
    } else if (
      id.includes(q) ||
      title.includes(q) ||
      desc.includes(q) ||
      cmd.keywords.some((kw) => kw.includes(q))
    ) {
      score = 40;
    }

    if (score > 0) {
      scored.push({ cmd, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.map((item) => item.cmd);
}

export function buildFdbEmbedTemplate(spaceId: string, tableId = "table_id"): string {
  const safeSpace = spaceId.trim() || "default";
  return `uri: fdb://${safeSpace}/table/${tableId}\nview: grid`;
}

export function buildFdbEmbedJsonTemplate(kind: "table" | "file" | "calendar" | "meeting" = "table", id = ""): string {
  return JSON.stringify({ kind, id });
}

export const CALLOUT_MARKDOWN_TEMPLATE = "> [!NOTE]\n> ";
export const TOGGLE_MARKDOWN_TEMPLATE =
  "<details>\n<summary>折叠标题</summary>\n\n内容\n</details>";
export const MATH_BLOCK_TEMPLATE = "$$\nE = mc^2\n$$";
export const MERMAID_BLOCK_TEMPLATE = "flowchart TD\n  A[Start] --> B[End]";

/* ── W4 Empty Page Starter Templates (Zero Emoji) ─────────────────────── */

export type StarterTemplateId = "meeting" | "prd" | "weekly";

/** Returns clean, zero-Emoji Markdown starter content for newly created empty pages. */
export function getStarterTemplateMarkdown(
  templateId: StarterTemplateId,
  isZh: boolean,
): { title: string; content: string } {
  switch (templateId) {
    case "meeting":
      return isZh
        ? {
            title: "会议纪要",
            content: [
              "## 基本信息",
              "",
              "- 日期：",
              "- 参会人：",
              "- 主题：",
              "",
              "## 讨论要点",
              "",
              "- ",
              "",
              "## 关键结论",
              "",
              "> [!NOTE]",
              "> 记录本次会议达成的核心决策与范围边界。",
              "",
              "## 后续行动项",
              "",
              "- [ ] 负责人 / 事项 / 截止时间",
            ].join("\n"),
          }
        : {
            title: "Meeting Notes",
            content: [
              "## Overview",
              "",
              "- Date:",
              "- Attendees:",
              "- Topic:",
              "",
              "## Discussion Notes",
              "",
              "- ",
              "",
              "## Decisions",
              "",
              "> [!NOTE]",
              "> Capture key decisions and agreed boundaries.",
              "",
              "## Action Items",
              "",
              "- [ ] Owner / Action / Due date",
            ].join("\n"),
          };
    case "prd":
      return isZh
        ? {
            title: "需求文档",
            content: [
              "## 背景与目标",
              "",
              "说明本次需求要解决的核心问题与预期收益。",
              "",
              "## 用户场景",
              "",
              "- 核心角色：",
              "- 触发路径：",
              "",
              "## 功能范围",
              "",
              "1. ",
              "2. ",
              "",
              "## 非目标与边界",
              "",
              "- ",
              "",
              "## 验收标准",
              "",
              "- [ ] 核心流程端到端验证通过",
              "- [ ] 边界异常与性能指标达标",
            ].join("\n"),
          }
        : {
            title: "Product Requirements",
            content: [
              "## Context & Goals",
              "",
              "Describe the core problem and measurable outcomes.",
              "",
              "## User Scenarios",
              "",
              "- Target user:",
              "- Entry workflow:",
              "",
              "## Scope",
              "",
              "1. ",
              "2. ",
              "",
              "## Non-Goals",
              "",
              "- ",
              "",
              "## Acceptance Criteria",
              "",
              "- [ ] End-to-end happy path verified",
              "- [ ] Edge cases and latency budgets met",
            ].join("\n"),
          };
    case "weekly":
      return isZh
        ? {
            title: "周报",
            content: [
              "## 本周完成",
              "",
              "- ",
              "",
              "## 关键进展与指标",
              "",
              "- ",
              "",
              "## 风险与阻塞",
              "",
              "- ",
              "",
              "## 下周计划",
              "",
              "- [ ] 优先级最高的交付项",
            ].join("\n"),
          }
        : {
            title: "Weekly Update",
            content: [
              "## Completed This Week",
              "",
              "- ",
              "",
              "## Key Highlights & Metrics",
              "",
              "- ",
              "",
              "## Risks & Blockers",
              "",
              "- ",
              "",
              "## Next Week Plan",
              "",
              "- [ ] Top priority deliverable",
            ].join("\n"),
          };
  }
}

/* ── W15/W16 Pure Lossless Markdown Builders ──────────────────────────── */

/** Builds an Obsidian/GitHub-compatible Callout blockquote (`> [!NOTE]\n> ...`). */
export function buildCalloutMarkdown(
  tone: CalloutTone = "NOTE",
  body = "",
): string {
  const safeTone = tone.toUpperCase() as CalloutTone;
  const trimmed = body.trim();
  if (!trimmed) {
    return `> [!${safeTone}]\n> `;
  }
  const lines = trimmed.split(/\r?\n/).map((line) => `> ${line}`);
  return `> [!${safeTone}]\n${lines.join("\n")}`;
}

/** Builds a lossless HTML/Markdown `<details>` collapsible toggle block. */
export function buildToggleMarkdown(
  summary = "折叠标题",
  body = "内容",
): string {
  const safeSummary = summary.trim() || "折叠标题";
  const safeBody = body.trim() || "内容";
  return `<details>\n<summary>${safeSummary}</summary>\n\n${safeBody}\n</details>`;
}

/** Builds a display-mode LaTeX math block (`$$\n...\n$$`). */
export function buildBlockMathMarkdown(expression = "E = mc^2"): string {
  const expr = expression.trim() || "E = mc^2";
  return `$$\n${expr}\n$$`;
}

/** Builds an inline LaTeX math expression (`$...$`). */
export function buildInlineMathMarkdown(expression: string): string {
  const expr = expression.trim();
  return expr ? `$${expr}$` : "";
}

/** Builds a fenced Mermaid diagram Markdown block. */
export function buildMermaidMarkdown(code = MERMAID_BLOCK_TEMPLATE): string {
  const body = code.trim() || MERMAID_BLOCK_TEMPLATE;
  return `\`\`\`mermaid\n${body}\n\`\`\``;
}

/**
 * Executes a slash command in `session`, first removing the trigger range (e.g. `/h2`).
 * Returns `true` if the command applied to the editor document.
 */
export function executeSlashCommand(
  session: RichEditorSession,
  cmdId: SlashCommandId,
  range: RichRange | null,
  opts?: { spaceId?: string; tableId?: string; embedKind?: "table" | "file" | "calendar" | "meeting"; embedId?: string },
): boolean {
  const deleteFirst = range && range.to > range.from ? deleteRange(range) : null;

  const runWithOptionalDelete = (cmd: ReturnType<typeof command>): boolean => {
    if (deleteFirst) {
      if (session.run(chain([deleteFirst, cmd]))) {
        return true;
      }
      session.run(deleteFirst);
    }
    return session.run(cmd);
  };

  switch (cmdId) {
    case "h1":
      return runWithOptionalDelete(setNode("heading", { level: 1 }));
    case "h2":
      return runWithOptionalDelete(setNode("heading", { level: 2 }));
    case "h3":
      return runWithOptionalDelete(setNode("heading", { level: 3 }));
    case "bullet":
      return runWithOptionalDelete(command("toggleBulletList"));
    case "ordered":
      return runWithOptionalDelete(command("toggleOrderedList"));
    case "task":
      return runWithOptionalDelete(command("toggleTaskList"));
    case "quote":
      return runWithOptionalDelete(command("toggleBlockquote"));
    case "callout": {
      if (deleteFirst) session.run(deleteFirst);
      const calloutNodes: RichNodeJSON[] = [
        {
          type: "blockquote",
          content: [
            {
              type: "paragraph",
              content: [
                { type: "text", text: "[!NOTE]" },
                { type: "hardBreak" },
                { type: "text", text: " " },
              ],
            },
          ],
        },
        { type: "paragraph" },
      ];
      return session.run(insertContent(calloutNodes));
    }
    case "toggle": {
      if (deleteFirst) session.run(deleteFirst);
      const toggleNodes: RichNodeJSON[] = [
        {
          type: "paragraph",
          content: [{ type: "text", text: "<details>" }],
        },
        {
          type: "paragraph",
          content: [{ type: "text", text: "<summary>折叠标题</summary>" }],
        },
        {
          type: "paragraph",
          content: [{ type: "text", text: "内容" }],
        },
        {
          type: "paragraph",
          content: [{ type: "text", text: "</details>" }],
        },
      ];
      return session.run(insertContent(toggleNodes));
    }
    case "code":
      return runWithOptionalDelete(setBlockType("codeBlock"));
    case "math": {
      if (deleteFirst) session.run(deleteFirst);
      const mathNodes: RichNodeJSON[] = [
        {
          type: "paragraph",
          content: [{ type: "text", text: "$$" }],
        },
        {
          type: "paragraph",
          content: [{ type: "text", text: "E = mc^2" }],
        },
        {
          type: "paragraph",
          content: [{ type: "text", text: "$$" }],
        },
      ];
      return session.run(insertContent(mathNodes));
    }
    case "mermaid": {
      if (deleteFirst) session.run(deleteFirst);
      const mermaidNodes: RichNodeJSON[] = [
        {
          type: "codeBlock",
          attrs: { language: "mermaid" },
          content: [{ type: "text", text: MERMAID_BLOCK_TEMPLATE }],
        },
        { type: "paragraph" },
      ];
      return session.run(insertContent(mermaidNodes));
    }
    case "divider":
      return runWithOptionalDelete(command("setHorizontalRule"));
    case "table":
      return runWithOptionalDelete(insertTable({ rows: 3, cols: 3, withHeaderRow: true }));
    case "embed-table": {
      const body = buildFdbEmbedTemplate(opts?.spaceId ?? "default", opts?.tableId);
      const embedNodes: RichNodeJSON[] = [
        {
          type: "codeBlock",
          attrs: { language: "fdb-embed" },
          content: [{ type: "text", text: body }],
        },
        {
          type: "paragraph",
        },
      ];
      if (deleteFirst) {
        session.run(deleteFirst);
      }
      return session.run(insertContent(embedNodes));
    }
    case "embed": {
      const body = buildFdbEmbedJsonTemplate(opts?.embedKind ?? "table", opts?.embedId ?? "");
      const embedNodes: RichNodeJSON[] = [
        {
          type: "codeBlock",
          attrs: { language: "fdb-embed" },
          content: [{ type: "text", text: body }],
        },
        { type: "paragraph" },
      ];
      if (deleteFirst) {
        session.run(deleteFirst);
      }
      return session.run(insertContent(embedNodes));
    }
  }
}

/* ── Selection Bubble Formatting State ────────────────────────────────── */

export interface SelectionFormatState {
  hasSelection: boolean;
  bold: boolean;
  italic: boolean;
  strike: boolean;
  code: boolean;
  link: boolean;
  linkHref: string;
  headingLevel: 0 | 1 | 2 | 3;
  inCodeBlock: boolean;
}

export const EMPTY_SELECTION_FORMAT: SelectionFormatState = {
  hasSelection: false,
  bold: false,
  italic: false,
  strike: false,
  code: false,
  link: false,
  linkHref: "",
  headingLevel: 0,
  inCodeBlock: false,
};

export function readSelectionFormatState(
  session: RichEditorSession,
  selection?: Pick<RichEditorSelection, "from" | "to" | "empty"> | null,
): SelectionFormatState {
  const rawSel = selection ?? (() => {
    const s = session.selection;
    const anchor = typeof s.anchor === "number" ? s.anchor : 0;
    const head = typeof s.head === "number" ? s.head : anchor;
    return {
      from: Math.min(anchor, head),
      to: Math.max(anchor, head),
      empty: anchor === head,
    };
  })();

  const hasSelection = !rawSel.empty && rawSel.to > rawSel.from;
  const linkAttrs = (session.getAttributes("link") ?? {}) as { href?: unknown };
  const headingLevel: 0 | 1 | 2 | 3 = session.isActive("heading", { level: 1 })
    ? 1
    : session.isActive("heading", { level: 2 })
      ? 2
      : session.isActive("heading", { level: 3 })
        ? 3
        : 0;

  return {
    hasSelection,
    bold: session.isActive("bold"),
    italic: session.isActive("italic"),
    strike: session.isActive("strike"),
    code: session.isActive("code"),
    link: session.isActive("link"),
    linkHref: typeof linkAttrs.href === "string" ? linkAttrs.href : "",
    headingLevel,
    inCodeBlock: session.isActive("codeBlock"),
  };
}

export function shouldShowBubbleMenu(
  formatState: SelectionFormatState,
  opts: {
    editable: boolean;
    composing: boolean;
    slashOpen: boolean;
    wikiOpen: boolean;
  },
): boolean {
  return (
    opts.editable &&
    !opts.composing &&
    !opts.slashOpen &&
    !opts.wikiOpen &&
    formatState.hasSelection &&
    !formatState.inCodeBlock
  );
}

/** Validates and normalizes user-typed link URLs (blocks dangerous schemes like `javascript:`). */
export function normalizeLinkHref(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^(javascript|vbscript|data):/i.test(trimmed)) {
    return null;
  }
  if (/^(https?:\/\/|mailto:|tel:|fdb:\/\/|\/|#)/i.test(trimmed)) {
    return trimmed;
  }
  return `https://${trimmed}`;
}

/* ── `[[` WikiLink Trigger & Candidates ───────────────────────────────── */

export interface WikiLinkTriggerMatch {
  from: number;
  to: number;
  query: string;
}

export interface WikiLinkCandidate {
  id: string;
  title: string;
  folderTitle: string | null;
  isCreateOption?: boolean;
}

/**
 * Pure detector for an active `[[query` trigger right before the caret inside a textblock.
 * Works regardless of whether the cursor is at line start or mid-sentence.
 */
export function detectWikiLinkInText(
  textBeforeCaret: string,
  caretPos: number,
): WikiLinkTriggerMatch | null {
  const openIdx = textBeforeCaret.lastIndexOf("[[");
  if (openIdx < 0) return null;
  const afterOpen = textBeforeCaret.slice(openIdx + 2);
  // Closed or multiline or nested bracket terminates trigger
  if (afterOpen.includes("]]") || afterOpen.includes("[") || afterOpen.includes("\n")) {
    return null;
  }
  const triggerLen = textBeforeCaret.length - openIdx;
  const from = caretPos - triggerLen;
  if (from < 0) return null;
  return {
    from,
    to: caretPos,
    query: afterOpen,
  };
}

/** Detects active `[[query` trigger at the current caret in a live `RichEditorSession`. */
export function detectWikiLinkInSession(session: RichEditorSession): WikiLinkTriggerMatch | null {
  const sel = session.selection;
  if (sel.type !== "text") return null;
  const anchor = typeof sel.anchor === "number" ? sel.anchor : 0;
  const head = typeof sel.head === "number" ? sel.head : anchor;
  if (anchor !== head || head <= 0) return null;
  if (session.isActive("codeBlock")) return null;

  try {
    const resolved = session.resolve(head) as { start?: number } | null;
    const blockStart = typeof resolved?.start === "number" ? resolved.start : Math.max(0, head - 80);
    const windowFrom = Math.max(blockStart, head - 80);
    const textBefore = session.textBetween(windowFrom, head, "\n");
    return detectWikiLinkInText(textBefore, head);
  } catch {
    return null;
  }
}

export function filterWikiLinkCandidates(
  allNodes: readonly KbNode[],
  query: string,
  currentPageId: string | null,
  maxItems = 8,
): WikiLinkCandidate[] {
  const q = query.trim().toLowerCase();
  const folderById = new Map<string, string>();
  for (const node of allNodes) {
    if (node.kind === "folder") {
      folderById.set(node.id, node.title);
    }
  }

  const scored: { candidate: WikiLinkCandidate; score: number }[] = [];
  let hasExactMatch = false;

  for (const node of allNodes) {
    if (node.kind !== "page") continue;
    const titleLower = node.title.trim().toLowerCase();
    if (q && titleLower === q) {
      hasExactMatch = true;
    }

    let score = 0;
    if (!q) {
      score = node.id === currentPageId ? 10 : 50;
    } else if (titleLower === q) {
      score = 100;
    } else if (titleLower.startsWith(q)) {
      score = 80;
    } else if (titleLower.includes(q)) {
      score = 50;
    }

    if (score > 0) {
      if (node.id === currentPageId) score -= 25;
      const parentId = node.parent_id ?? node.folder_id ?? null;
      scored.push({
        candidate: {
          id: node.id,
          title: node.title,
          folderTitle: parentId ? (folderById.get(parentId) ?? null) : null,
        },
        score,
      });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.candidate.title.localeCompare(b.candidate.title));
  const results = scored.slice(0, maxItems).map((item) => item.candidate);

  const trimmedQuery = query.trim();
  if (trimmedQuery && !hasExactMatch) {
    results.push({
      id: `__create__:${trimmedQuery}`,
      title: trimmedQuery,
      folderTitle: null,
      isCreateOption: true,
    });
  }

  return results;
}

/**
 * Replaces the `[[query` range in `session` with `[[targetTitle]]`.
 * Absorbs an immediately following `]]` if the editor/user already typed closing brackets.
 */
export function applyWikiLinkCompletion(
  session: RichEditorSession,
  match: WikiLinkTriggerMatch,
  targetTitle: string,
): boolean {
  let replaceTo = match.to;
  try {
    const trailing = session.textBetween(match.to, match.to + 2, "");
    if (trailing === "]]") {
      replaceTo = match.to + 2;
    }
  } catch {
    // End of document — ignore
  }
  const inserted = `[[${targetTitle}]]`;
  return session.run(insertContentAt({ from: match.from, to: replaceTo }, inserted));
}

/* ── Breadcrumbs ──────────────────────────────────────────────────────── */

export interface BreadcrumbSegment {
  id: string;
  title: string;
  kind: "folder" | "page";
}

export function buildNodeBreadcrumbs(
  allNodes: readonly KbNode[],
  page: KbNode | null,
  liveTitle?: string,
): BreadcrumbSegment[] {
  if (!page) return [];
  const byId = new Map<string, KbNode>();
  for (const node of allNodes) {
    byId.set(node.id, node);
  }

  const ancestors: BreadcrumbSegment[] = [];
  const visited = new Set<string>([page.id]);
  let cursorParent = page.parent_id ?? page.folder_id ?? null;

  while (cursorParent && !visited.has(cursorParent)) {
    visited.add(cursorParent);
    const parentNode = byId.get(cursorParent);
    if (!parentNode) break;
    ancestors.unshift({
      id: parentNode.id,
      title: parentNode.title,
      kind: parentNode.kind === "folder" ? "folder" : "page",
    });
    cursorParent = parentNode.parent_id ?? parentNode.folder_id ?? null;
  }

  const displayTitle = (liveTitle ?? "").trim() || page.title;
  return [
    ...ancestors,
    {
      id: page.id,
      title: displayTitle,
      kind: "page",
    },
  ];
}

/* ── ProseMirror Outline Heading Positions ────────────────────────────── */

export interface DocHeadingPosition {
  id: string;
  index: number;
  level: 1 | 2 | 3;
  text: string;
  /** Document position of the heading node start (inner text starts at `pos + 1`). */
  pos: number;
}

function collectPlainText(node: RichNodeJSON): string {
  if (typeof node.text === "string") return node.text;
  if (!Array.isArray(node.content)) return "";
  return node.content.map(collectPlainText).join("");
}

function proseMirrorNodeSize(node: RichNodeJSON): number {
  if (node.type === "text") {
    return typeof node.text === "string" ? node.text.length : 0;
  }
  if (!Array.isArray(node.content)) {
    // Leaf / atom node (horizontalRule, hardBreak, image)
    return 1;
  }
  let inner = 0;
  for (const child of node.content) {
    inner += proseMirrorNodeSize(child);
  }
  return inner + 2;
}

/**
 * Walks a ProseMirror `RichNodeJSON` document and extracts all H1-H3 headings
 * with their exact document positions for `RichEditorRef.scrollToPosition`.
 */
export function extractHeadingPositionsFromDoc(doc: RichNodeJSON | null | undefined): DocHeadingPosition[] {
  if (!doc || !Array.isArray(doc.content)) return [];
  const results: DocHeadingPosition[] = [];

  const walkChildren = (children: RichNodeJSON[], startPos: number) => {
    let offset = startPos;
    for (const child of children) {
      if (child.type === "heading") {
        const rawLevel = Number(child.attrs?.level ?? 1);
        if (rawLevel >= 1 && rawLevel <= 3) {
          const text = collectPlainText(child).trim();
          if (text) {
            const idx = results.length;
            results.push({
              id: `h-${idx}-${text.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")}`,
              index: idx,
              level: rawLevel as 1 | 2 | 3,
              text,
              pos: offset,
            });
          }
        }
      } else if (Array.isArray(child.content) && child.content.length > 0) {
        // Recurse into containers (e.g. blockquote) where content starts at offset + 1
        walkChildren(child.content, offset + 1);
      }
      offset += proseMirrorNodeSize(child);
    }
  };

  walkChildren(doc.content, 0);
  return results;
}

/**
 * Scrolls and places the selection caret on a heading inside `RichEditor`.
 */
export function jumpToHeadingPosition(
  session: RichEditorSession,
  pos: number,
  scrollFn?: (pos: number, opts?: { block?: "start" | "center" | "end" | "nearest"; animated?: boolean }) => void,
): boolean {
  const targetCaret = Math.max(1, pos + 1);
  if (scrollFn) {
    scrollFn(pos, { block: "start", animated: true });
  }
  return session.run(setTextSelection(targetCaret));
}

/* ── `fdb-embed`, Mermaid, LaTeX, Callout, Toggle & Image Directive Parsers ── */

export interface FdbEmbedItem {
  uri: string;
  view?: string;
  filter?: string;
}

export type ParsedFdbEmbedKind = "table" | "file" | "calendar" | "meeting" | "unknown";

export interface ParsedFdbEmbedBlock {
  index: number;
  kind: ParsedFdbEmbedKind;
  id: string;
  spaceId?: string;
  uri?: string;
  view?: string;
  filter?: string;
  title?: string;
  pluginId?: string;
  raw: string;
  startOffset: number;
  endOffset: number;
}

function normalizeEmbedKind(raw: unknown): ParsedFdbEmbedKind {
  if (typeof raw !== "string") return "unknown";
  const lower = raw.trim().toLowerCase();
  if (lower === "table" || lower === "tables" || lower === "database") return "table";
  if (lower === "file" || lower === "files" || lower === "asset") return "file";
  if (lower === "calendar" || lower === "event") return "calendar";
  if (lower === "meeting" || lower === "recording") return "meeting";
  return "unknown";
}

function parseFdbUri(uri: string): { spaceId?: string; kind: ParsedFdbEmbedKind; id: string } {
  const m = /^fdb:\/\/([^/\s]+)\/([^/\s]+)\/([^\s?#]+)/i.exec(uri.trim());
  if (!m) return { kind: "unknown", id: "" };
  return {
    spaceId: m[1],
    kind: normalizeEmbedKind(m[2]),
    id: m[3],
  };
}

/**
 * Extracts all `fdb-embed` fenced blocks in Markdown, supporting both JSON specs
 * (`{"kind":"table","id":"tbl-1","view":"grid"}`) and key-value URI specs (`uri: fdb://default/table/tbl-1`).
 */
export function parseFdbEmbedBlocks(markdown: string): ParsedFdbEmbedBlock[] {
  const results: ParsedFdbEmbedBlock[] = [];
  const fenceRegex = /```fdb-embed[ \t]*\r?\n([\s\S]*?)```/g;
  let match = fenceRegex.exec(markdown);
  let idx = 0;

  while (match !== null) {
    const body = (match[1] ?? "").trim();
    const startOffset = match.index;
    const endOffset = match.index + match[0].length;

    let kind: ParsedFdbEmbedKind = "unknown";
    let id = "";
    let spaceId: string | undefined;
    let uri: string | undefined;
    let view: string | undefined;
    let filter: string | undefined;
    let title: string | undefined;
    let pluginId: string | undefined;

    if (body.startsWith("{")) {
      try {
        const parsed = JSON.parse(body) as Record<string, unknown>;
        if (typeof parsed.uri === "string" && parsed.uri.trim()) {
          uri = parsed.uri.trim();
          const fromUri = parseFdbUri(uri);
          spaceId = fromUri.spaceId;
          kind = fromUri.kind;
          id = fromUri.id;
        }
        if (typeof parsed.kind === "string") kind = normalizeEmbedKind(parsed.kind);
        if (typeof parsed.id === "string") id = parsed.id.trim();
        if (typeof parsed.spaceId === "string" && parsed.spaceId.trim()) spaceId = parsed.spaceId.trim();
        if (typeof parsed.space_id === "string" && parsed.space_id.trim()) spaceId = parsed.space_id.trim();
        if (typeof parsed.view === "string" && parsed.view.trim()) view = parsed.view.trim();
        if (typeof parsed.filter === "string" && parsed.filter.trim()) filter = parsed.filter.trim();
        if (typeof parsed.title === "string" && parsed.title.trim()) title = parsed.title.trim();
        if (typeof parsed.pluginId === "string" && parsed.pluginId.trim()) pluginId = parsed.pluginId.trim();
        if (typeof parsed.plugin_id === "string" && parsed.plugin_id.trim()) pluginId = parsed.plugin_id.trim();
        if (!uri && kind !== "unknown" && id) {
          uri = `fdb://${spaceId ?? "default"}/${kind}/${id}`;
        }
      } catch {
        // Malformed JSON — still emit with kind: "unknown" so caller can render fallback
      }
    } else {
      for (const rawLine of body.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) continue;
        const colon = line.indexOf(":");
        if (colon <= 0) continue;
        const key = line.slice(0, colon).trim().toLowerCase();
        const val = line.slice(colon + 1).trim().replace(/^["']|["']$/g, "");
        if (!val) continue;
        if (key === "uri") {
          uri = val;
          const fromUri = parseFdbUri(val);
          spaceId = fromUri.spaceId;
          if (kind === "unknown") kind = fromUri.kind;
          if (!id) id = fromUri.id;
        } else if (key === "kind") {
          kind = normalizeEmbedKind(val);
        } else if (key === "id") {
          id = val;
        } else if (key === "view") {
          view = val;
        } else if (key === "filter") {
          filter = val;
        } else if (key === "title") {
          title = val;
        } else if (key === "plugin" || key === "plugin_id") {
          pluginId = val;
        }
      }
      if (!uri && kind !== "unknown" && id) {
        uri = `fdb://${spaceId ?? "default"}/${kind}/${id}`;
      }
    }

    results.push({
      index: idx,
      kind,
      id,
      spaceId,
      uri,
      view,
      filter,
      title,
      pluginId,
      raw: body,
      startOffset,
      endOffset,
    });
    idx += 1;
    match = fenceRegex.exec(markdown);
  }

  return results;
}

export function extractFdbEmbeds(markdown: string): FdbEmbedItem[] {
  const results: FdbEmbedItem[] = [];
  const seen = new Set<string>();
  for (const block of parseFdbEmbedBlocks(markdown)) {
    if (block.uri && !seen.has(block.uri)) {
      seen.add(block.uri);
      results.push({ uri: block.uri, view: block.view, filter: block.filter });
    }
  }
  return results;
}

export interface MermaidBlockItem {
  index: number;
  source: string;
  diagramType: string;
  nodeCount: number;
  edgeCount: number;
  startOffset: number;
  endOffset: number;
}

/** Extracts `mermaid` fenced code blocks with detected diagram type and basic graph metrics. */
export function extractMermaidBlocks(markdown: string): MermaidBlockItem[] {
  const results: MermaidBlockItem[] = [];
  const fenceRegex = /```mermaid[ \t]*\r?\n([\s\S]*?)```/g;
  let match = fenceRegex.exec(markdown);
  let idx = 0;

  while (match !== null) {
    const source = (match[1] ?? "").trim();
    const lines = source
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith("%%"));
    const header = lines[0] ?? "";
    const typeMatch = /^([A-Za-z][A-Za-z0-9_-]*)/.exec(header);
    const diagramType = typeMatch ? typeMatch[1] : "flowchart";

    const nodes = new Set<string>();
    let edgeCount = 0;
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i];
      const edgeMatch = /^([A-Za-z0-9_]+)(?:\[[^\]]*\]|\([^)]*\)|\{[^}]*\})?\s*(?:-->|==>|-.->|-->>|->>|--)\s*(?:\|[^|]*\|\s*)?([A-Za-z0-9_]+)/.exec(line);
      if (edgeMatch) {
        nodes.add(edgeMatch[1]);
        nodes.add(edgeMatch[2]);
        edgeCount += 1;
      }
    }

    results.push({
      index: idx,
      source,
      diagramType,
      nodeCount: nodes.size,
      edgeCount,
      startOffset: match.index,
      endOffset: match.index + match[0].length,
    });
    idx += 1;
    match = fenceRegex.exec(markdown);
  }

  return results;
}

export interface LatexMathBlockItem {
  index: number;
  display: boolean;
  expression: string;
  startOffset: number;
  endOffset: number;
}

/**
 * Extracts display (`$$...$$`) and inline (`$...$`) LaTeX math expressions from Markdown,
 * ignoring fenced code blocks and inline backtick code spans.
 */
export function extractLatexMathBlocks(markdown: string): LatexMathBlockItem[] {
  // Replace fenced code blocks and inline code spans with equal-length spaces to preserve offsets
  const masked = markdown
    .replace(/```[\s\S]*?```/g, (m) => " ".repeat(m.length))
    .replace(/`[^`\n]*`/g, (m) => " ".repeat(m.length));

  const results: LatexMathBlockItem[] = [];
  const occupied: [number, number][] = [];

  // 1. Display math: $$ ... $$
  const blockRegex = /\$\$([\s\S]+?)\$\$/g;
  let m = blockRegex.exec(masked);
  while (m !== null) {
    const expr = (m[1] ?? "").trim();
    if (expr) {
      occupied.push([m.index, m.index + m[0].length]);
      results.push({
        index: results.length,
        display: true,
        expression: expr,
        startOffset: m.index,
        endOffset: m.index + m[0].length,
      });
    }
    m = blockRegex.exec(masked);
  }

  // 2. Inline math: $...$ (non-empty, single line, not preceded/followed by $)
  const inlineRegex = /(?<!\$)\$(?!\$)([^\n$]+?)(?<!\$)\$(?!\$)/g;
  let im = inlineRegex.exec(masked);
  while (im !== null) {
    const start = im.index;
    const end = im.index + im[0].length;
    const overlaps = occupied.some(([a, b]) => start < b && end > a);
    const expr = (im[1] ?? "").trim();
    if (!overlaps && expr) {
      results.push({
        index: results.length,
        display: false,
        expression: expr,
        startOffset: start,
        endOffset: end,
      });
    }
    im = inlineRegex.exec(masked);
  }

  results.sort((a, b) => a.startOffset - b.startOffset);
  return results.map((item, i) => ({ ...item, index: i }));
}

export type MarkdownImageAlign = "left" | "center" | "right";

export interface MarkdownImageDirective {
  url: string;
  caption: string;
  width?: number;
  widthPercent?: number;
  align?: MarkdownImageAlign;
  raw: string;
  startOffset?: number;
  endOffset?: number;
}

/**
 * Parses a single Markdown image directive such as `![caption|width=480|align=center](url)`
 * or `![diagram|width=75%|align=left](https://example.com/a.png)`.
 */
export function parseImageDirective(rawMarkdownImage: string): MarkdownImageDirective | null {
  const m = /^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)$/.exec(rawMarkdownImage.trim());
  if (!m) return null;

  const altRaw = m[1] ?? "";
  const url = m[2] ?? "";
  const parts = altRaw.split("|");
  const captionParts: string[] = [];
  let width: number | undefined;
  let widthPercent: number | undefined;
  let align: MarkdownImageAlign | undefined;

  for (const rawPart of parts) {
    const part = rawPart.trim();
    const widthMatch = /^width\s*=\s*(\d+)(%)?$/i.exec(part);
    if (widthMatch) {
      const num = Number(widthMatch[1]);
      if (Number.isFinite(num) && num > 0) {
        if (widthMatch[2] === "%") {
          widthPercent = Math.min(100, Math.max(10, num));
        } else {
          width = num;
        }
      }
      continue;
    }
    const alignMatch = /^align\s*=\s*(left|center|right)$/i.exec(part);
    if (alignMatch) {
      align = alignMatch[1].toLowerCase() as MarkdownImageAlign;
      continue;
    }
    if (part.length > 0 || captionParts.length === 0) {
      captionParts.push(part);
    }
  }

  return {
    url,
    caption: captionParts.join("|").trim(),
    width,
    widthPercent,
    align,
    raw: rawMarkdownImage.trim(),
  };
}

/** Extracts all Markdown image directives (outside fenced code blocks). */
export function extractImageDirectives(markdown: string): MarkdownImageDirective[] {
  const masked = markdown.replace(/```[\s\S]*?```/g, (m) => " ".repeat(m.length));
  const results: MarkdownImageDirective[] = [];
  const imgRegex = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let m = imgRegex.exec(masked);

  while (m !== null) {
    const parsed = parseImageDirective(m[0]);
    if (parsed) {
      results.push({
        ...parsed,
        startOffset: m.index,
        endOffset: m.index + m[0].length,
      });
    }
    m = imgRegex.exec(masked);
  }
  return results;
}

/** Serializes an image directive back to lossless Markdown syntax `![caption|width=...|align=...](url)`. */
export function formatImageDirective(input: {
  url: string;
  caption?: string;
  width?: number;
  widthPercent?: number;
  align?: MarkdownImageAlign;
}): string {
  const safeCaption = (input.caption ?? "").replace(/[\[\]|]/g, "").trim();
  const tokens: string[] = [];
  if (safeCaption) tokens.push(safeCaption);
  if (typeof input.widthPercent === "number" && Number.isFinite(input.widthPercent)) {
    tokens.push(`width=${Math.round(input.widthPercent)}%`);
  } else if (typeof input.width === "number" && Number.isFinite(input.width)) {
    tokens.push(`width=${Math.round(input.width)}`);
  }
  if (input.align) {
    tokens.push(`align=${input.align}`);
  }
  return `![${tokens.join("|")}](${input.url})`;
}

export type CalloutTone = "NOTE" | "TIP" | "IMPORTANT" | "WARNING" | "CAUTION";

export interface CalloutBlockItem {
  tone: CalloutTone;
  body: string;
}

/** Extracts GitHub/Obsidian-compatible callout blockquotes (`> [!NOTE] ...`). */
export function extractCalloutBlocks(markdown: string): CalloutBlockItem[] {
  const results: CalloutBlockItem[] = [];
  const lines = markdown.split(/\r?\n/);
  let i = 0;
  let inFence = false;
  while (i < lines.length) {
    if (/^\s*```/.test(lines[i])) {
      inFence = !inFence;
      i += 1;
      continue;
    }
    if (inFence) {
      i += 1;
      continue;
    }
    const header = /^>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i.exec(lines[i]);
    if (header) {
      const tone = header[1].toUpperCase() as CalloutTone;
      const bodyLines: string[] = [];
      if (header[2].trim()) bodyLines.push(header[2].trim());
      i += 1;
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        bodyLines.push(lines[i].replace(/^>\s?/, ""));
        i += 1;
      }
      results.push({ tone, body: bodyLines.join("\n").trim() });
      continue;
    }
    i += 1;
  }
  return results;
}

export interface ToggleBlockItem {
  summary: string;
  body: string;
}

/** Extracts `<details><summary>...</summary>...</details>` collapsible blocks. */
export function extractToggleBlocks(markdown: string): ToggleBlockItem[] {
  const masked = markdown.replace(/```[\s\S]*?```/g, (m) => " ".repeat(m.length));
  const results: ToggleBlockItem[] = [];
  const toggleRegex = /<details>\s*<summary>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>/gi;
  let m = toggleRegex.exec(masked);
  while (m !== null) {
    results.push({
      summary: (m[1] ?? "").trim(),
      body: (m[2] ?? "").trim(),
    });
    m = toggleRegex.exec(masked);
  }
  return results;
}

/* ── Structured Line-by-Line Diff Helper ──────────────────────────────── */

export interface SimpleDiffLine {
  kind: "context" | "added" | "removed";
  text: string;
}

/** Pure LCS line-by-line diff used for compact inline previews (e.g., AI selection diff). */
export function computeLineDiff(oldText: string, newText: string): SimpleDiffLine[] {
  const a = oldText ? oldText.split(/\r?\n/) : [];
  const b = newText ? newText.split(/\r?\n/) : [];
  const n = a.length;
  const m = b.length;

  // Guard against oversized inputs in inline previews
  if (n * m > 40000) {
    return [
      ...a.map((text): SimpleDiffLine => ({ kind: "removed", text })),
      ...b.map((text): SimpleDiffLine => ({ kind: "added", text })),
    ];
  }

  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      if (a[i] === b[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const result: SimpleDiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      result.push({ kind: "context", text: a[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      result.push({ kind: "removed", text: a[i] });
      i += 1;
    } else {
      result.push({ kind: "added", text: b[j] });
      j += 1;
    }
  }
  while (i < n) {
    result.push({ kind: "removed", text: a[i] });
    i += 1;
  }
  while (j < m) {
    result.push({ kind: "added", text: b[j] });
    j += 1;
  }
  return result;
}

/* ── Paste File Helpers ───────────────────────────────────────────────── */

export function isImageMime(mime: string | null | undefined, filename?: string): boolean {
  if (mime && mime.toLowerCase().startsWith("image/")) return true;
  if (filename && /\.(png|jpe?g|gif|webp|svg|bmp|heic)$/i.test(filename)) return true;
  return false;
}

export function parseLocalFileUri(uri: string): string | null {
  const trimmed = uri.trim();
  if (!trimmed.startsWith("file://")) return null;
  try {
    return decodeURIComponent(trimmed.slice("file://".length));
  } catch {
    return trimmed.slice("file://".length);
  }
}

export function buildPastedFileMarkdown(name: string, url: string, mime?: string | null): string {
  const safeName = name.replace(/[\[\]]/g, "") || "file";
  if (isImageMime(mime, safeName)) {
    return `![${safeName}](${url})`;
  }
  return `[${safeName}](${url})`;
}

/**
 * Unescapes ProseMirror's Markdown serializer escaping of `[[WikiLinks]]` (`\[\[foo\]\]` -> `[[foo]]`)
 * and `<details>` / `<summary>` tags outside fenced code blocks so pure Markdown and Obsidian exports stay lossless.
 */
export function normalizeWikiLinksMarkdown(markdown: string): string {
  const lines = markdown.split("\n");
  let inFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    lines[i] = line
      .replace(
        /\\\[\\\[([^\n]+?)\\\]\\\]/g,
        (_m, inner: string) => `[[${inner.replace(/\\([|#\]])/g, "$1")}]]`,
      )
      .replace(/\\<(\/?(?:details|summary))\\?>/gi, "<$1>")
      .replace(/\\\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\\?\]/gi, "[!$1]");
  }
  return lines.join("\n");
}

export function getSessionMarkdown(session: RichEditorSession): string {
  return normalizeWikiLinksMarkdown(session.getMarkdown());
}

/* ── Top-Level Block Indexing & Notion Side-Handle Operations ─────────── */

export type BlockTurnIntoTarget =
  | "paragraph"
  | "h1"
  | "h2"
  | "h3"
  | "bullet"
  | "ordered"
  | "task"
  | "quote"
  | "callout"
  | "toggle"
  | "code";

export interface TopLevelBlockInfo {
  index: number;
  /** Document position right before this top-level node. */
  pos: number;
  /** Document position right after this top-level node (`pos + size`). */
  endPos: number;
  /** ProseMirror nodeSize of this top-level node. */
  size: number;
  node: RichNodeJSON;
  type: string;
  headingLevel?: 1 | 2 | 3;
}

/** Enumerates every top-level block in a ProseMirror document with exact `[pos, endPos]` offsets. */
export function listTopLevelBlocks(doc: RichNodeJSON | null | undefined): TopLevelBlockInfo[] {
  if (!doc || !Array.isArray(doc.content)) return [];
  const blocks: TopLevelBlockInfo[] = [];
  let offset = 0;

  for (let i = 0; i < doc.content.length; i += 1) {
    const child = doc.content[i];
    const size = proseMirrorNodeSize(child);
    const rawLevel = child.type === "heading" ? Number(child.attrs?.level ?? 1) : 0;
    const headingLevel =
      rawLevel === 1 || rawLevel === 2 || rawLevel === 3 ? (rawLevel as 1 | 2 | 3) : undefined;
    blocks.push({
      index: i,
      pos: offset,
      endPos: offset + size,
      size,
      node: child,
      type: child.type,
      headingLevel,
    });
    offset += size;
  }

  return blocks;
}

/** Finds the top-level block containing `pos` (clamping cleanly to boundary blocks). */
export function findTopLevelBlockAtPos(
  doc: RichNodeJSON | null | undefined,
  pos: number,
): TopLevelBlockInfo | null {
  const blocks = listTopLevelBlocks(doc);
  if (blocks.length === 0) return null;
  if (pos <= 0) return blocks[0];
  for (const block of blocks) {
    if (pos >= block.pos && pos < block.endPos) {
      return block;
    }
  }
  return blocks[blocks.length - 1];
}

/** Resolves the active top-level block for either a hovered pointer position or current selection. */
export function resolveActiveTopLevelBlock(
  session: RichEditorSession,
  preferredPos?: number | null,
): TopLevelBlockInfo | null {
  try {
    const doc = session.getJSON();
    if (typeof preferredPos === "number" && Number.isFinite(preferredPos) && preferredPos >= 0) {
      return findTopLevelBlockAtPos(doc, preferredPos);
    }
    const sel = session.selection;
    const anchor = typeof sel.anchor === "number" ? sel.anchor : 0;
    return findTopLevelBlockAtPos(doc, anchor);
  } catch {
    return null;
  }
}

/** Maps a top-level block to its active `BlockTurnIntoTarget` kind (if applicable). */
export function getBlockTurnIntoKind(block: TopLevelBlockInfo | null): BlockTurnIntoTarget | null {
  if (!block) return null;
  switch (block.type) {
    case "paragraph": {
      const plain = collectPlainText(block.node).trim();
      if (/^<details>/i.test(plain)) return "toggle";
      return "paragraph";
    }
    case "heading":
      if (block.headingLevel === 1) return "h1";
      if (block.headingLevel === 2) return "h2";
      if (block.headingLevel === 3) return "h3";
      return "h1";
    case "bulletList":
      return "bullet";
    case "orderedList":
      return "ordered";
    case "taskList":
      return "task";
    case "blockquote": {
      const plain = collectPlainText(block.node).trim();
      if (/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/i.test(plain)) return "callout";
      return "quote";
    }
    case "codeBlock":
      return "code";
    default:
      return null;
  }
}

function cloneNodeJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function extractInlineContentFromBlock(node: RichNodeJSON): RichNodeJSON[] {
  if (node.type === "codeBlock") {
    const plain = collectPlainText(node);
    return plain ? [{ type: "text", text: plain }] : [];
  }
  if (node.type === "paragraph" || node.type === "heading") {
    return Array.isArray(node.content) ? cloneNodeJson(node.content) : [];
  }
  if (Array.isArray(node.content)) {
    const collected: RichNodeJSON[] = [];
    for (const child of node.content) {
      const inner = extractInlineContentFromBlock(child);
      if (inner.length > 0) {
        if (collected.length > 0) {
          collected.push({ type: "text", text: " " });
        }
        collected.push(...inner);
      }
    }
    return collected;
  }
  return [];
}

function buildTargetBlockNode(source: RichNodeJSON, target: BlockTurnIntoTarget): RichNodeJSON {
  if (target === "code") {
    const text = collectPlainText(source);
    return text
      ? { type: "codeBlock", content: [{ type: "text", text }] }
      : { type: "codeBlock" };
  }

  const inline = extractInlineContentFromBlock(source);
  const para: RichNodeJSON =
    inline.length > 0 ? { type: "paragraph", content: inline } : { type: "paragraph" };

  switch (target) {
    case "paragraph":
      return para;
    case "h1":
      return inline.length > 0
        ? { type: "heading", attrs: { level: 1 }, content: inline }
        : { type: "heading", attrs: { level: 1 } };
    case "h2":
      return inline.length > 0
        ? { type: "heading", attrs: { level: 2 }, content: inline }
        : { type: "heading", attrs: { level: 2 } };
    case "h3":
      return inline.length > 0
        ? { type: "heading", attrs: { level: 3 }, content: inline }
        : { type: "heading", attrs: { level: 3 } };
    case "bullet":
      return {
        type: "bulletList",
        content: [{ type: "listItem", content: [para] }],
      };
    case "ordered":
      return {
        type: "orderedList",
        content: [{ type: "listItem", content: [para] }],
      };
    case "task":
      return {
        type: "taskList",
        content: [{ type: "taskItem", attrs: { checked: false }, content: [para] }],
      };
    case "quote":
      return {
        type: "blockquote",
        content: [para],
      };
    case "callout": {
      const plain = collectPlainText(source).trim();
      const alreadyTagged = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/i.test(plain);
      const calloutInline: RichNodeJSON[] = alreadyTagged
        ? inline
        : [{ type: "text", text: "[!NOTE] " }, ...inline];
      return {
        type: "blockquote",
        content: [{ type: "paragraph", content: calloutInline }],
      };
    }
    case "toggle": {
      const plain = collectPlainText(source).trim() || "折叠标题";
      return {
        type: "paragraph",
        content: [
          {
            type: "text",
            text: `<details><summary>${plain}</summary>\n\n内容\n\n</details>`,
          },
        ],
      };
    }
  }
}

function replaceTopLevelBlocks(
  session: RichEditorSession,
  nextContent: RichNodeJSON[],
  caretPos?: number,
): boolean {
  const safeContent = nextContent.length > 0 ? nextContent : [{ type: "paragraph" }];
  session.setContent({ type: "doc", content: safeContent }, "json");
  if (typeof caretPos === "number" && Number.isFinite(caretPos)) {
    const blocks = listTopLevelBlocks(session.getJSON());
    const maxPos = blocks.length > 0 ? Math.max(1, blocks[blocks.length - 1].endPos - 1) : 1;
    const clamped = Math.max(1, Math.min(caretPos, maxPos));
    try {
      session.run(setTextSelection(clamped));
    } catch {
      // Ignore non-textblock target positions
    }
  }
  return true;
}

/** Inserts a new paragraph directly below `block` (optionally pre-filled with `/` to invoke the slash menu). */
export function insertBlockBelowWithSlash(
  session: RichEditorSession,
  block: TopLevelBlockInfo,
  insertSlash = true,
): { applied: boolean; slashRange: RichRange | null } {
  const blocks = listTopLevelBlocks(session.getJSON());
  const idx = Math.max(0, Math.min(block.index, blocks.length - 1));
  const nextNodes = blocks.map((b) => cloneNodeJson(b.node));
  const newBlock: RichNodeJSON = insertSlash
    ? { type: "paragraph", content: [{ type: "text", text: "/" }] }
    : { type: "paragraph" };
  nextNodes.splice(idx + 1, 0, newBlock);

  const insertedPos = (blocks[idx]?.endPos ?? 0);
  const caretPos = insertSlash ? insertedPos + 2 : insertedPos + 1;
  const applied = replaceTopLevelBlocks(session, nextNodes, caretPos);
  return {
    applied,
    slashRange: insertSlash ? { from: insertedPos + 1, to: insertedPos + 2 } : null,
  };
}

/** Converts the top-level block at `block.index` into `target` while preserving inline text & marks. */
export function turnBlockInto(
  session: RichEditorSession,
  block: TopLevelBlockInfo,
  target: BlockTurnIntoTarget,
): boolean {
  const blocks = listTopLevelBlocks(session.getJSON());
  if (block.index < 0 || block.index >= blocks.length) return false;
  const nextNodes = blocks.map((b) => cloneNodeJson(b.node));
  nextNodes[block.index] = buildTargetBlockNode(blocks[block.index].node, target);
  const caretOffset =
    target === "bullet" || target === "ordered" || target === "task"
      ? 3
      : target === "quote" || target === "callout"
        ? 2
        : 1;
  return replaceTopLevelBlocks(session, nextNodes, blocks[block.index].pos + caretOffset);
}

/** Duplicates the top-level block immediately below itself. */
export function duplicateBlock(session: RichEditorSession, block: TopLevelBlockInfo): boolean {
  const blocks = listTopLevelBlocks(session.getJSON());
  if (block.index < 0 || block.index >= blocks.length) return false;
  const nextNodes = blocks.map((b) => cloneNodeJson(b.node));
  const clone = cloneNodeJson(blocks[block.index].node);
  nextNodes.splice(block.index + 1, 0, clone);
  return replaceTopLevelBlocks(session, nextNodes, blocks[block.index].endPos + 1);
}

/** Moves the top-level block one slot up. Returns `false` when already the first block. */
export function moveBlockUp(session: RichEditorSession, block: TopLevelBlockInfo): boolean {
  const blocks = listTopLevelBlocks(session.getJSON());
  if (block.index <= 0 || block.index >= blocks.length) return false;
  const nextNodes = blocks.map((b) => cloneNodeJson(b.node));
  const [moved] = nextNodes.splice(block.index, 1);
  nextNodes.splice(block.index - 1, 0, moved);
  return replaceTopLevelBlocks(session, nextNodes, blocks[block.index - 1].pos + 1);
}

/** Moves the top-level block one slot down. Returns `false` when already the last block. */
export function moveBlockDown(session: RichEditorSession, block: TopLevelBlockInfo): boolean {
  const blocks = listTopLevelBlocks(session.getJSON());
  if (block.index < 0 || block.index >= blocks.length - 1) return false;
  const nextNodes = blocks.map((b) => cloneNodeJson(b.node));
  const [moved] = nextNodes.splice(block.index, 1);
  nextNodes.splice(block.index + 1, 0, moved);
  const newCaret = blocks[block.index].pos + blocks[block.index + 1].size + 1;
  return replaceTopLevelBlocks(session, nextNodes, newCaret);
}

/** Reorders a top-level block from `fromIndex` to `toIndex` (W14 pointer drag drop). */
export function reorderBlockToIndex(
  session: RichEditorSession,
  fromIndex: number,
  toIndex: number,
): boolean {
  const blocks = listTopLevelBlocks(session.getJSON());
  if (
    fromIndex < 0 ||
    fromIndex >= blocks.length ||
    toIndex < 0 ||
    toIndex >= blocks.length ||
    fromIndex === toIndex
  ) {
    return false;
  }
  const nextNodes = blocks.map((b) => cloneNodeJson(b.node));
  const [moved] = nextNodes.splice(fromIndex, 1);
  nextNodes.splice(toIndex, 0, moved);
  return replaceTopLevelBlocks(session, nextNodes);
}

/** Deletes the top-level block (leaving a single empty paragraph if it was the only block). */
export function deleteBlock(session: RichEditorSession, block: TopLevelBlockInfo): boolean {
  const blocks = listTopLevelBlocks(session.getJSON());
  if (block.index < 0 || block.index >= blocks.length) return false;
  const nextNodes = blocks.map((b) => cloneNodeJson(b.node));
  nextNodes.splice(block.index, 1);
  const caretPos = block.index > 0 ? blocks[block.index - 1].pos + 1 : 1;
  return replaceTopLevelBlocks(session, nextNodes, caretPos);
}

/**
 * Computes the vertical centering offset (px) to align the 24px block side-handle row
 * cleanly with the first-line text baseline of each top-level block type (W8).
 */
export function computeBlockHandleBaselineOffset(block: TopLevelBlockInfo | null): number {
  if (!block) return 0;
  if (block.type === "heading") {
    if (block.headingLevel === 1) return 4;
    if (block.headingLevel === 2) return 2;
    if (block.headingLevel === 3) return 1;
  }
  if (block.type === "codeBlock") return 6;
  if (block.type === "blockquote") return 2;
  return 0;
}

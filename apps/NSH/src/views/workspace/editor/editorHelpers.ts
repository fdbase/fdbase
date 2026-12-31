/**
 * Pure domain helpers and ProseMirror command runners for the NSH Document Editor.
 * Covers `/` slash commands, selection bubble formatting state, `[[` WikiLink detection/filtering,
 * top-bar breadcrumbs, outline heading positions, `fdb-embed` extraction, and file paste formatting.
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
  | "code"
  | "divider"
  | "table"
  | "embed-table";

export interface SlashCommandDef {
  id: SlashCommandId;
  badge: string;
  titleKey: keyof EditorCopy;
  descKey: keyof EditorCopy;
  keywords: readonly string[];
}

export const SLASH_COMMANDS: readonly SlashCommandDef[] = [
  {
    id: "h1",
    badge: "H1",
    titleKey: "cmdH1",
    descKey: "cmdH1Desc",
    keywords: ["h1", "heading1", "title", "标题1", "一级标题", "大标题"],
  },
  {
    id: "h2",
    badge: "H2",
    titleKey: "cmdH2",
    descKey: "cmdH2Desc",
    keywords: ["h2", "heading2", "subtitle", "标题2", "二级标题"],
  },
  {
    id: "h3",
    badge: "H3",
    titleKey: "cmdH3",
    descKey: "cmdH3Desc",
    keywords: ["h3", "heading3", "标题3", "三级标题"],
  },
  {
    id: "bullet",
    badge: "•",
    titleKey: "cmdBullet",
    descKey: "cmdBulletDesc",
    keywords: ["ul", "bullet", "list", "unordered", "无序列表", "列表", "项目符号"],
  },
  {
    id: "ordered",
    badge: "1.",
    titleKey: "cmdOrdered",
    descKey: "cmdOrderedDesc",
    keywords: ["ol", "ordered", "number", "numbered", "有序列表", "编号"],
  },
  {
    id: "task",
    badge: "☐",
    titleKey: "cmdTask",
    descKey: "cmdTaskDesc",
    keywords: ["todo", "task", "checkbox", "check", "待办", "清单", "任务"],
  },
  {
    id: "quote",
    badge: "❝",
    titleKey: "cmdQuote",
    descKey: "cmdQuoteDesc",
    keywords: ["quote", "blockquote", "callout", "引用", "摘录"],
  },
  {
    id: "code",
    badge: "</>",
    titleKey: "cmdCode",
    descKey: "cmdCodeDesc",
    keywords: ["code", "codeblock", "fence", "snippet", "代码块", "代码"],
  },
  {
    id: "divider",
    badge: "—",
    titleKey: "cmdDivider",
    descKey: "cmdDividerDesc",
    keywords: ["hr", "divider", "rule", "line", "separator", "分割线", "分隔线"],
  },
  {
    id: "table",
    badge: "⊞",
    titleKey: "cmdTable",
    descKey: "cmdTableDesc",
    keywords: ["table", "grid", "markdown", "表格", "制表"],
  },
  {
    id: "embed-table",
    badge: "⬡",
    titleKey: "cmdEmbedTable",
    descKey: "cmdEmbedTableDesc",
    keywords: ["embed", "fdb", "fdb-embed", "database", "多维表", "嵌入", "嵌入多维表"],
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

/**
 * Executes a slash command in `session`, first removing the trigger range (e.g. `/h2`).
 * Returns `true` if the command applied to the editor document.
 */
export function executeSlashCommand(
  session: RichEditorSession,
  cmdId: SlashCommandId,
  range: RichRange | null,
  opts?: { spaceId?: string; tableId?: string },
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
    case "code":
      return runWithOptionalDelete(setBlockType("codeBlock"));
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

/* ── `fdb-embed` Extraction ───────────────────────────────────────────── */

export interface FdbEmbedItem {
  uri: string;
  view?: string;
  filter?: string;
}

export function extractFdbEmbeds(markdown: string): FdbEmbedItem[] {
  const results: FdbEmbedItem[] = [];
  const seen = new Set<string>();
  const fenceRegex = /```fdb-embed\s*\r?\n([\s\S]*?)```/g;
  let match = fenceRegex.exec(markdown);
  while (match !== null) {
    const body = match[1] ?? "";
    let uri = "";
    let view: string | undefined;
    let filter: string | undefined;
    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const colon = line.indexOf(":");
      if (colon <= 0) continue;
      const key = line.slice(0, colon).trim().toLowerCase();
      const val = line.slice(colon + 1).trim().replace(/^["']|["']$/g, "");
      if (key === "uri" && val) uri = val;
      if (key === "view" && val) view = val;
      if (key === "filter" && val) filter = val;
    }
    if (uri && !seen.has(uri)) {
      seen.add(uri);
      results.push({ uri, view, filter });
    }
    match = fenceRegex.exec(markdown);
  }
  return results;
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
 * outside fenced code blocks so pure Markdown and Obsidian exports stay 100% lossless.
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
    lines[i] = line.replace(
      /\\\[\\\[([^\n]+?)\\\]\\\]/g,
      (_m, inner: string) => `[[${inner.replace(/\\([|#\]])/g, "$1")}]]`,
    );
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
    case "paragraph":
      return "paragraph";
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
    case "blockquote":
      return "quote";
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
      : target === "quote"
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

/** Deletes the top-level block (leaving a single empty paragraph if it was the only block). */
export function deleteBlock(session: RichEditorSession, block: TopLevelBlockInfo): boolean {
  const blocks = listTopLevelBlocks(session.getJSON());
  if (block.index < 0 || block.index >= blocks.length) return false;
  const nextNodes = blocks.map((b) => cloneNodeJson(b.node));
  nextNodes.splice(block.index, 1);
  const caretPos = block.index > 0 ? blocks[block.index - 1].pos + 1 : 1;
  return replaceTopLevelBlocks(session, nextNodes, caretPos);
}

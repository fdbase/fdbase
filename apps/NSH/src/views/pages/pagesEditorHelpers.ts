/**
 * Pure helpers shared by `PagesView` / `PageEditorCanvas` (rich-session factory, chrome
 * storage key, and `fdb-embed` table cell formatting). No NSH signals or JSX live here.
 */
import {
  CodeBlockHighlight,
  createRichEditor,
  RichImage,
  RichLink,
  type RichEditorPlugin,
  type RichEditorSession,
  search,
  StarterKit,
  suggestion,
  TableKit,
  TaskList,
} from "nsh/base";

export function pageChromeStorageKey(pageId: string): string {
  return `fdbase.page.chrome.${pageId}`;
}

export const SLASH_SUGGESTION_KEY = "slash";

export function createPageRichSession(
  initialMarkdown: string,
  extraPlugins: RichEditorPlugin[] = [],
): RichEditorSession {
  return createRichEditor({
    content: initialMarkdown,
    format: "markdown",
    editable: true,
    extensions: [
      StarterKit.configure({
        codeBlockHighlight: false,
        taskList: false,
        link: false,
        image: false,
      }),
      TableKit,
      CodeBlockHighlight,
      TaskList,
      RichLink,
      RichImage.configure({ inline: true }),
    ],
    plugins: [
      suggestion({
        key: SLASH_SUGGESTION_KEY,
        char: "/",
        allowSpaces: false,
        allowedPrefixes: [" "],
        captureKeys: ["ArrowUp", "ArrowDown", "Enter", "Tab"],
      }),
      search({
        matchClass: "bg-amber-400/30",
        activeMatchClass: "bg-amber-400/70",
      }),
      ...extraPlugins,
    ],
  });
}

function formatEmbedCellObject(obj: Record<string, unknown>): string {
  const start = obj.start ?? obj.startDate ?? obj.start_date ?? obj.from;
  const end = obj.end ?? obj.endDate ?? obj.end_date ?? obj.to;
  if (start !== undefined || end !== undefined) {
    const s = start !== undefined && start !== null ? String(start).trim() : "";
    const e = end !== undefined && end !== null ? String(end).trim() : "";
    if (s && e) return `${s} ~ ${e}`;
    return s || e;
  }
  for (const key of [
    "label",
    "name",
    "title",
    "display_name",
    "displayName",
    "text",
    "email",
    "value",
    "id",
  ]) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) return val.trim();
    if (typeof val === "number") return String(val);
  }
  return "";
}

export function formatEmbedCellValue(v: unknown): string | number | boolean | null | undefined {
  if (v === null || v === undefined || typeof v === "number" || typeof v === "boolean") {
    return v;
  }
  if (typeof v === "string") {
    // Strip internal reminder metadata from date_range strings (e.g. "2026-01-12 ~ 2026-02-05 | remind:...")
    const cleanedRemind = v.replace(/\s*\|\s*remind:.*$/i, "").trim();
    // Format serialized relation strings ("Label|fdb://...") cleanly as labels
    if (cleanedRemind.includes("|fdb://")) {
      return cleanedRemind
        .split(",")
        .map((part) => part.split("|fdb://")[0]?.trim() ?? "")
        .filter((part) => part.length > 0)
        .join(" · ");
    }
    return cleanedRemind;
  }
  if (Array.isArray(v)) {
    const parts = v
      .map((item) => {
        if (item === null || item === undefined) return "";
        if (typeof item === "string" || typeof item === "number" || typeof item === "boolean") {
          return String(item).trim();
        }
        if (typeof item === "object") {
          return formatEmbedCellObject(item as Record<string, unknown>);
        }
        return "";
      })
      .filter((s) => s.length > 0);
    return parts.join(" · ");
  }
  if (typeof v === "object") {
    return formatEmbedCellObject(v as Record<string, unknown>);
  }
  return String(v);
}

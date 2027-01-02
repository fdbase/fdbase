/**
 * Pure theme/style builders for `RichEditor` inside `PageEditorCanvas`, driven by reading
 * font size (`small` / `default` / `large`) and workspace typography preferences.
 */
import { DEFAULT_TYPOGRAPHY, resolveMonoFontFamily } from "../../lib/typography";
import type { ChromeFontSize } from "../workspace/chrome/WorkspacePageChrome";

export interface PageEditorTypography {
  uiFontSize?: number;
  uiFontWeight: number;
  headingFontWeight: number;
  codeFontSize: number;
  monoFamily: Parameters<typeof resolveMonoFontFamily>[0];
}

export function buildPageEditorClasses(fontSize: ChromeFontSize) {
  return {
    root: "text-foreground",
    content: "text-foreground pl-12 pr-2 pb-24",
    caret: "bg-foreground",
    placeholder: "text-ink-tertiary",
    selection: "bg-tint-strong",
    gapCursor: "bg-foreground",
    dropCursor: "bg-cobalt",
    bulletMarker: "text-ink-tertiary",
    orderedMarker: "text-ink-tertiary tabular-nums",
    taskCheckbox:
      "h-4 w-4 rounded-[4px] border border-outline bg-background checked:bg-primary checked:border-primary mr-2 mt-0.5",
    taskCheckmark: "text-primary-foreground",
    selectedCell: "bg-tint-strong",
    tableGrip: "bg-tint-strong rounded-xs",
    tableResizeHandle: "bg-cobalt",
    tableDropIndicator: "bg-cobalt",
    nodes: {
      "heading[level=1]": "text-2xl font-semibold text-foreground mt-5 mb-2",
      "heading[level=2]": "text-xl font-semibold text-foreground mt-4 mb-1.5",
      "heading[level=3]": "text-lg font-medium text-foreground mt-3 mb-1",
      paragraph:
        fontSize === "large"
          ? "text-lg text-foreground my-1.5"
          : fontSize === "small"
            ? "text-sm text-foreground my-1"
            : "text-base text-foreground my-1",
      blockquote: "border-l-2 border-outline pl-3.5 py-0.5 my-2 text-ink-secondary",
      bulletList: "pl-5 my-1.5 gap-0.5",
      orderedList: "pl-5 my-1.5 gap-0.5",
      listItem: "my-0.5",
      taskList: "pl-1 my-1.5 gap-1",
      taskItem: "my-0.5",
      codeBlock:
        "bg-code-bg border border-border rounded-[8px] px-3.5 py-2.5 my-2 font-mono text-sm text-foreground",
      horizontalRule: "h-[1px] bg-border my-4",
      table: "my-3 border border-border rounded-[8px] overflow-hidden",
      tableRow: "border-b border-border",
      tableHeader:
        "bg-surface px-3 py-2 text-sm font-medium text-ink-secondary border-r border-border",
      tableCell: "px-3 py-2 text-base text-foreground border-r border-border",
      image: "rounded-[8px] my-2 max-w-full",
    },
    marks: {
      bold: "font-semibold text-foreground",
      italic: "italic text-foreground",
      strike: "line-through text-ink-tertiary",
      underline: "underline text-foreground",
      code: "bg-code-bg px-1.5 py-0.5 rounded-[4px] font-mono text-sm text-foreground",
      link: "text-cobalt underline",
    },
  };
}

export function buildPageEditorStyles(fontSize: ChromeFontSize, prefs: PageEditorTypography) {
  const baseSize = prefs.uiFontSize ?? DEFAULT_TYPOGRAPHY.uiFontSize;
  const sizeOffset = fontSize === "large" ? 3 : fontSize === "small" ? 0 : 1;
  const bodySize = baseSize + sizeOffset;
  const lineHeight = bodySize + (fontSize === "large" ? 13 : fontSize === "small" ? 10 : 11);
  const letterSpacing = fontSize === "large" ? 0.25 : fontSize === "small" ? 0.1 : 0.2;
  const baseText = {
    fontWeight: prefs.uiFontWeight,
    fontSize: bodySize,
    lineHeight,
    letterSpacing,
  };
  return {
    root: baseText,
    content: baseText,
    nodes: {
      "heading[level=1]": { fontWeight: prefs.headingFontWeight },
      "heading[level=2]": { fontWeight: prefs.headingFontWeight },
      "heading[level=3]": { fontWeight: prefs.headingFontWeight },
      codeBlock: {
        fontSize: prefs.codeFontSize,
        fontFamily: resolveMonoFontFamily(prefs.monoFamily),
      },
    },
  };
}

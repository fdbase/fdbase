import { Popover as BasePopover } from "@base-ui/react/popover";
import { $createCodeNode } from "@lexical/code";
import {
  INSERT_CHECK_LIST_COMMAND,
  INSERT_ORDERED_LIST_COMMAND,
  INSERT_UNORDERED_LIST_COMMAND,
} from "@lexical/list";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { $createHeadingNode, $createQuoteNode } from "@lexical/rich-text";
import { $setBlocksType } from "@lexical/selection";
import { $createTableNodeWithDimensions } from "@lexical/table";
import {
  $createParagraphNode,
  $getSelection,
  $insertNodes,
  $isRangeSelection,
  $isTextNode,
  COMMAND_PRIORITY_HIGH,
  KEY_ARROW_DOWN_COMMAND,
  KEY_ARROW_UP_COMMAND,
  KEY_ENTER_COMMAND,
  KEY_ESCAPE_COMMAND,
  type LexicalEditor,
} from "lexical";
import {
  AlertCircle,
  CheckSquare,
  ChevronRightSquare,
  Code2,
  GitBranch,
  Heading1,
  Heading2,
  Heading3,
  ImagePlus,
  List,
  ListOrdered,
  Quote,
  Sigma,
  Table2,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";

import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { useI18n } from "@/lib/i18n";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import { toneCn } from "@/lib/tone-cn";
import { useModalStack, useToneBasePortal } from "@/lib/tone-portal";
import {
  $createWikiCalloutNode,
  $createWikiDetailsNode,
  $createWikiMathNode,
  $createWikiMermaidNode,
  type WikiCalloutKind,
} from "./wiki-nodes-core";

export interface WikiSlashCommand {
  id: string;
  labelKey: TranslationKey;
  keywords: string[];
  icon: ReactNode;
  run: (editor: LexicalEditor) => void;
}

interface SlashMatchState {
  query: string;
  rect: DOMRect;
  offsetStart: number;
  offsetEnd: number;
  anchorKey: string;
}

function readCaretRect(): DOMRect | null {
  if (typeof window === "undefined") return null;
  const domSel = window.getSelection();
  if (!domSel || domSel.rangeCount === 0) return null;
  const range = domSel.getRangeAt(0).cloneRange();
  range.collapse(true);
  const rects = range.getClientRects();
  if (rects.length > 0) return rects[0]!;
  const rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0 && range.startContainer instanceof Element) {
    return range.startContainer.getBoundingClientRect();
  }
  return rect;
}

function insertBlockNode(
  editor: LexicalEditor,
  createNode: () =>
    | ReturnType<typeof $createWikiCalloutNode>
    | ReturnType<typeof $createWikiDetailsNode>
    | ReturnType<typeof $createWikiMathNode>
    | ReturnType<typeof $createWikiMermaidNode>
    | ReturnType<typeof $createTableNodeWithDimensions>,
): void {
  editor.update(() => {
    const node = createNode();
    const trailing = $createParagraphNode();
    $insertNodes([node, trailing]);
    trailing.selectStart();
  });
}

export interface WikiSlashMenuProps {
  onTriggerImageUpload?: () => void;
}

export function WikiSlashMenu({ onTriggerImageUpload }: WikiSlashMenuProps) {
  const [editor] = useLexicalComposerContext();
  const { t } = useI18n();
  const portal = useToneBasePortal();
  const [match, setMatch] = useState<SlashMatchState | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const { zIndex } = useModalStack(Boolean(match), undefined, "floating");

  const insertCallout = useCallback((ed: LexicalEditor, kind: WikiCalloutKind) => {
    insertBlockNode(ed, () => $createWikiCalloutNode(kind, ""));
  }, []);

  const commands = useMemo<ReadonlyArray<WikiSlashCommand>>(
    () => [
      {
        id: "h1",
        labelKey: "wiki.slash.h1",
        keywords: ["h1", "heading", "title", "标题", "一级"],
        icon: (
          <Heading1 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
        run: (ed) =>
          ed.update(() => {
            const sel = $getSelection();
            if ($isRangeSelection(sel)) $setBlocksType(sel, () => $createHeadingNode("h1"));
          }),
      },
      {
        id: "h2",
        labelKey: "wiki.slash.h2",
        keywords: ["h2", "heading", "subtitle", "标题", "二级"],
        icon: (
          <Heading2 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
        run: (ed) =>
          ed.update(() => {
            const sel = $getSelection();
            if ($isRangeSelection(sel)) $setBlocksType(sel, () => $createHeadingNode("h2"));
          }),
      },
      {
        id: "h3",
        labelKey: "wiki.slash.h3",
        keywords: ["h3", "heading", "标题", "三级"],
        icon: (
          <Heading3 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
        run: (ed) =>
          ed.update(() => {
            const sel = $getSelection();
            if ($isRangeSelection(sel)) $setBlocksType(sel, () => $createHeadingNode("h3"));
          }),
      },
      {
        id: "ul",
        labelKey: "wiki.slash.bulletList",
        keywords: ["bullet", "list", "ul", "列表", "无序"],
        icon: <List className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
        run: (ed) => ed.dispatchCommand(INSERT_UNORDERED_LIST_COMMAND, undefined),
      },
      {
        id: "ol",
        labelKey: "wiki.slash.orderedList",
        keywords: ["number", "ordered", "ol", "有序", "编号"],
        icon: (
          <ListOrdered className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
        run: (ed) => ed.dispatchCommand(INSERT_ORDERED_LIST_COMMAND, undefined),
      },
      {
        id: "todo",
        labelKey: "wiki.slash.checkList",
        keywords: ["todo", "task", "check", "任务", "清单"],
        icon: (
          <CheckSquare className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
        run: (ed) => ed.dispatchCommand(INSERT_CHECK_LIST_COMMAND, undefined),
      },
      {
        id: "quote",
        labelKey: "wiki.slash.quote",
        keywords: ["quote", "blockquote", "引用"],
        icon: <Quote className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
        run: (ed) =>
          ed.update(() => {
            const sel = $getSelection();
            if ($isRangeSelection(sel)) $setBlocksType(sel, () => $createQuoteNode());
          }),
      },
      {
        id: "callout-note",
        labelKey: "wiki.slash.calloutNote",
        keywords: ["callout", "note", "info", "提示", "说明"],
        icon: (
          <AlertCircle className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
        run: (ed) => insertCallout(ed, "NOTE"),
      },
      {
        id: "callout-warning",
        labelKey: "wiki.slash.calloutWarning",
        keywords: ["warning", "alert", "callout", "警告", "注意"],
        icon: (
          <AlertCircle className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
        run: (ed) => insertCallout(ed, "WARNING"),
      },
      {
        id: "details",
        labelKey: "wiki.slash.details",
        keywords: ["details", "toggle", "collapse", "折叠"],
        icon: (
          <ChevronRightSquare
            className="h-3.5 w-3.5"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
        ),
        run: (ed) =>
          insertBlockNode(ed, () => $createWikiDetailsNode(t("wiki.details.defaultSummary"), "")),
      },
      {
        id: "code",
        labelKey: "wiki.slash.codeBlock",
        keywords: ["code", "snippet", "代码"],
        icon: <Code2 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
        run: (ed) =>
          ed.update(() => {
            const sel = $getSelection();
            if ($isRangeSelection(sel)) $setBlocksType(sel, () => $createCodeNode("typescript"));
          }),
      },
      {
        id: "math",
        labelKey: "wiki.slash.math",
        keywords: ["math", "katex", "latex", "formula", "公式", "数学"],
        icon: <Sigma className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
        run: (ed) => insertBlockNode(ed, () => $createWikiMathNode("E = mc^2")),
      },
      {
        id: "mermaid",
        labelKey: "wiki.slash.mermaid",
        keywords: ["mermaid", "diagram", "flowchart", "流程图", "图表"],
        icon: (
          <GitBranch className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
        run: (ed) =>
          insertBlockNode(ed, () => $createWikiMermaidNode("flowchart LR\n  A[Start] --> B[Done]")),
      },
      {
        id: "table",
        labelKey: "wiki.slash.table",
        keywords: ["table", "grid", "表格"],
        icon: <Table2 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
        run: (ed) => insertBlockNode(ed, () => $createTableNodeWithDimensions(3, 3, true)),
      },
      ...(onTriggerImageUpload
        ? [
            {
              id: "image",
              labelKey: "wiki.slash.image" as TranslationKey,
              keywords: ["image", "img", "photo", "图片", "上传"],
              icon: (
                <ImagePlus
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              ),
              run: () => onTriggerImageUpload(),
            },
          ]
        : []),
    ],
    [insertCallout, onTriggerImageUpload, t],
  );

  const filtered = useMemo(() => {
    if (!match) return commands;
    const q = match.query.trim().toLowerCase();
    if (!q) return commands;
    return commands.filter((cmd) => {
      const label = t(cmd.labelKey).toLowerCase();
      return label.includes(q) || cmd.keywords.some((k) => k.toLowerCase().includes(q));
    });
  }, [commands, match, t]);

  const executeCommand = useCallback(
    (cmd: WikiSlashCommand) => {
      if (!match) return;
      editor.update(() => {
        const sel = $getSelection();
        if ($isRangeSelection(sel) && sel.isCollapsed()) {
          const anchorNode = sel.anchor.getNode();
          if ($isTextNode(anchorNode) && anchorNode.getKey() === match.anchorKey) {
            const text = anchorNode.getTextContent();
            const before = text.slice(0, match.offsetStart);
            const after = text.slice(match.offsetEnd);
            anchorNode.setTextContent(before + after);
            anchorNode.select(before.length, before.length);
          }
        }
      });
      setMatch(null);
      cmd.run(editor);
    },
    [editor, match],
  );

  useEffect(() => {
    return editor.registerUpdateListener(({ editorState }) => {
      editorState.read(() => {
        const sel = $getSelection();
        if (!$isRangeSelection(sel) || !sel.isCollapsed()) {
          setMatch(null);
          return;
        }
        const anchorNode = sel.anchor.getNode();
        if (!$isTextNode(anchorNode)) {
          setMatch(null);
          return;
        }
        const text = anchorNode.getTextContent().slice(0, sel.anchor.offset);
        const slashHit = text.match(/(?:^|\s)\/([^\s/]{0,24})$/);
        if (!slashHit) {
          setMatch(null);
          return;
        }
        const query = slashHit[1] ?? "";
        const slashOffset = text.length - query.length - 1;
        const rect = readCaretRect();
        if (!rect) {
          setMatch(null);
          return;
        }
        setMatch({
          query,
          rect,
          offsetStart: slashOffset,
          offsetEnd: sel.anchor.offset,
          anchorKey: anchorNode.getKey(),
        });
        setSelectedIndex(0);
      });
    });
  }, [editor]);

  useEffect(() => {
    if (!match) return;
    const unregDown = editor.registerCommand(
      KEY_ARROW_DOWN_COMMAND,
      (evt) => {
        if (evt.isComposing || filtered.length === 0) return false;
        evt.preventDefault();
        setSelectedIndex((idx) => (idx + 1) % filtered.length);
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
    const unregUp = editor.registerCommand(
      KEY_ARROW_UP_COMMAND,
      (evt) => {
        if (evt.isComposing || filtered.length === 0) return false;
        evt.preventDefault();
        setSelectedIndex((idx) => (idx - 1 + filtered.length) % filtered.length);
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
    const unregEnter = editor.registerCommand(
      KEY_ENTER_COMMAND,
      (evt) => {
        if (evt?.isComposing || filtered.length === 0) return false;
        evt?.preventDefault();
        const cmd = filtered[selectedIndex] ?? filtered[0];
        if (cmd) executeCommand(cmd);
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
    const unregEsc = editor.registerCommand(
      KEY_ESCAPE_COMMAND,
      (evt) => {
        evt.preventDefault();
        setMatch(null);
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
    return () => {
      unregDown();
      unregUp();
      unregEnter();
      unregEsc();
    };
  }, [editor, executeCommand, filtered, match, selectedIndex]);

  const virtualAnchor = useMemo(
    () => (match ? { getBoundingClientRect: () => match.rect } : null),
    [match],
  );

  return (
    <>
      <span ref={portal.probeRef} style={{ display: "none" }} aria-hidden="true" />
      <BasePopover.Root
        open={Boolean(match)}
        modal={false}
        onOpenChange={(open) => {
          if (!open) setMatch(null);
        }}
      >
        <BasePopover.Portal container={portal.container}>
          <div
            data-tone-portal-layer="true"
            {...portal.attrs}
            className={portal.className || undefined}
            style={{
              display: "contents",
              ...(portal.inlineVars as React.CSSProperties),
            }}
          >
            <BasePopover.Positioner
              anchor={virtualAnchor}
              side="bottom"
              align="start"
              sideOffset={6}
              collisionPadding={8}
              style={{ zIndex }}
            >
              <BasePopover.Popup
                initialFocus={false}
                finalFocus={false}
                aria-label={t("wiki.slash.menuAria")}
                className="tone-glass-floating w-64 rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] p-1.5 text-[var(--tone-ink)] outline-none focus-visible:shadow-[var(--tone-shadow-focus)]"
              >
                <div className="px-2 py-1 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                  {t("wiki.slash.title")}
                </div>
                <div className="tone-scrollbar max-h-64 space-y-0.5 overflow-y-auto">
                  {filtered.length === 0 ? (
                    <div className="px-2 py-3 text-center text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      {t("wiki.slash.empty")}
                    </div>
                  ) : (
                    filtered.map((cmd, idx) => (
                      <button
                        key={cmd.id}
                        type="button"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          executeCommand(cmd);
                        }}
                        onMouseEnter={() => setSelectedIndex(idx)}
                        className={toneCn(
                          "flex w-full items-center gap-2 rounded-[var(--tone-radius-sm)] px-2 py-1.5 text-left text-[length:var(--tone-text-xs)] transition-colors",
                          idx === selectedIndex
                            ? "bg-[var(--tone-bg-hover)] font-medium text-[var(--tone-ink)]"
                            : "text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-subtle)]",
                        )}
                      >
                        <span className="shrink-0 text-[var(--tone-ink-muted)]">{cmd.icon}</span>
                        <span className="truncate">{t(cmd.labelKey)}</span>
                      </button>
                    ))
                  )}
                </div>
              </BasePopover.Popup>
            </BasePopover.Positioner>
          </div>
        </BasePopover.Portal>
      </BasePopover.Root>
    </>
  );
}

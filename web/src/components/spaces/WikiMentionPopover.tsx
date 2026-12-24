import { Popover as BasePopover } from "@base-ui/react/popover";
import { $createLinkNode } from "@lexical/link";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import {
  $createParagraphNode,
  $createTextNode,
  $getSelection,
  $insertNodes,
  $isRangeSelection,
  $isTextNode,
  COMMAND_PRIORITY_HIGH,
  KEY_ARROW_DOWN_COMMAND,
  KEY_ARROW_UP_COMMAND,
  KEY_ENTER_COMMAND,
  KEY_ESCAPE_COMMAND,
} from "lexical";
import { FileText, Link2, Search } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { isAbortError, kbApi } from "@/api";
import { ToneBadge } from "@/components/ui/badge";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { formatEntityKind } from "@/lib/human-format";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import { useModalStack, useToneBasePortal } from "@/lib/tone-portal";
import type { FederatedSearchItem } from "@/types";
import { $createWikiResourceCardNode } from "./wiki-nodes-core";

interface MentionTriggerState {
  trigger: "[[" | "@";
  query: string;
  rect: DOMRect;
  offsetStart: number;
  offsetEnd: number;
  anchorKey: string;
  isStandaloneLine: boolean;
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

export interface WikiMentionPopoverProps {
  spaceSlug: string;
}

export function WikiMentionPopover({ spaceSlug }: WikiMentionPopoverProps) {
  const [editor] = useLexicalComposerContext();
  const { t } = useI18n();
  const portal = useToneBasePortal();
  const [trigger, setTrigger] = useState<MentionTriggerState | null>(null);
  const [searchState, setSearchState] = useState<{
    key: string;
    items: FederatedSearchItem[];
  }>({ key: "", items: [] });
  const [selectedIndex, setSelectedIndex] = useState(0);
  const { zIndex } = useModalStack(Boolean(trigger), undefined, "floating");
  const searchKey = trigger ? `${spaceSlug}:${trigger.query.trim()}` : "";
  const items = useMemo(
    () => (trigger && searchState.key === searchKey ? searchState.items : []),
    [searchKey, searchState.items, searchState.key, trigger],
  );
  const loading = Boolean(trigger && searchState.key !== searchKey);

  useEffect(() => {
    return editor.registerUpdateListener(({ editorState }) => {
      editorState.read(() => {
        const sel = $getSelection();
        if (!$isRangeSelection(sel) || !sel.isCollapsed()) {
          setTrigger(null);
          return;
        }
        const anchorNode = sel.anchor.getNode();
        if (!$isTextNode(anchorNode)) {
          setTrigger(null);
          return;
        }
        const fullText = anchorNode.getTextContent();
        const beforeCursor = fullText.slice(0, sel.anchor.offset);

        const wikiHit = beforeCursor.match(/\[\[([^[\]\n]{0,48})$/);
        const atHit = !wikiHit ? beforeCursor.match(/(?:^|\s)@([^\s@\n]{0,32})$/) : null;
        if (!wikiHit && !atHit) {
          setTrigger(null);
          return;
        }
        const rect = readCaretRect();
        if (!rect) {
          setTrigger(null);
          return;
        }
        if (wikiHit) {
          const query = wikiHit[1] ?? "";
          const offsetStart = beforeCursor.length - query.length - 2;
          setTrigger({
            trigger: "[[",
            query,
            rect,
            offsetStart,
            offsetEnd: sel.anchor.offset,
            anchorKey: anchorNode.getKey(),
            isStandaloneLine:
              beforeCursor.slice(0, offsetStart).trim() === "" &&
              fullText.slice(sel.anchor.offset).trim() === "",
          });
        } else if (atHit) {
          const query = atHit[1] ?? "";
          const offsetStart = beforeCursor.length - query.length - 1;
          setTrigger({
            trigger: "@",
            query,
            rect,
            offsetStart,
            offsetEnd: sel.anchor.offset,
            anchorKey: anchorNode.getKey(),
            isStandaloneLine:
              beforeCursor.slice(0, offsetStart).trim() === "" &&
              fullText.slice(sel.anchor.offset).trim() === "",
          });
        }
      });
    });
  }, [editor]);

  useEffect(() => {
    if (!trigger) return;
    const currentKey = searchKey;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      kbApi
        .searchFederated(trigger.query.trim() || " ", {
          space: spaceSlug,
          limit: 8,
          signal: controller.signal,
        })
        .then((res) => {
          if (controller.signal.aborted) return;
          setSearchState({ key: currentKey, items: res });
          setSelectedIndex(0);
        })
        .catch((err: unknown) => {
          if (!isAbortError(err) && !controller.signal.aborted) {
            setSearchState({ key: currentKey, items: [] });
          }
        });
    }, 150);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [searchKey, spaceSlug, trigger]);

  const insertResource = useCallback(
    (item: FederatedSearchItem, asCard = false) => {
      if (!trigger) return;
      const uri = item.uri?.trim();
      if (!uri) return;
      const label = item.title?.trim() || uri;
      editor.update(() => {
        const sel = $getSelection();
        if (!$isRangeSelection(sel) || !sel.isCollapsed()) return;
        const anchorNode = sel.anchor.getNode();
        if ($isTextNode(anchorNode) && anchorNode.getKey() === trigger.anchorKey) {
          const text = anchorNode.getTextContent();
          const before = text.slice(0, trigger.offsetStart);
          const after = text.slice(trigger.offsetEnd);
          if (asCard && trigger.isStandaloneLine) {
            const topBlock = anchorNode.getTopLevelElementOrThrow();
            const card = $createWikiResourceCardNode(uri);
            const nextPara = $createParagraphNode();
            topBlock.replace(card);
            card.insertAfter(nextPara);
            nextPara.selectStart();
            return;
          }
          anchorNode.setTextContent(before);
          const linkNode = $createLinkNode(uri);
          linkNode.append($createTextNode(label));
          const afterNode = $createTextNode(after ? after : " ");
          anchorNode.insertAfter(linkNode);
          linkNode.insertAfter(afterNode);
          afterNode.select(after ? 0 : 1, after ? 0 : 1);
          return;
        }
        const linkNode = $createLinkNode(uri);
        linkNode.append($createTextNode(label));
        $insertNodes([linkNode, $createTextNode(" ")]);
      });
      setTrigger(null);
    },
    [editor, trigger],
  );

  useEffect(() => {
    if (!trigger) return;
    const unregDown = editor.registerCommand(
      KEY_ARROW_DOWN_COMMAND,
      (evt) => {
        if (evt.isComposing || items.length === 0) return false;
        evt.preventDefault();
        setSelectedIndex((idx) => (idx + 1) % items.length);
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
    const unregUp = editor.registerCommand(
      KEY_ARROW_UP_COMMAND,
      (evt) => {
        if (evt.isComposing || items.length === 0) return false;
        evt.preventDefault();
        setSelectedIndex((idx) => (idx - 1 + items.length) % items.length);
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
    const unregEnter = editor.registerCommand(
      KEY_ENTER_COMMAND,
      (evt) => {
        if (evt?.isComposing || items.length === 0) return false;
        evt?.preventDefault();
        const picked = items[selectedIndex] ?? items[0];
        if (picked) insertResource(picked, trigger.isStandaloneLine && Boolean(evt?.shiftKey));
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
    const unregEsc = editor.registerCommand(
      KEY_ESCAPE_COMMAND,
      (evt) => {
        evt.preventDefault();
        setTrigger(null);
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
  }, [editor, insertResource, items, selectedIndex, trigger]);

  const virtualAnchor = useMemo(
    () => (trigger ? { getBoundingClientRect: () => trigger.rect } : null),
    [trigger],
  );

  return (
    <>
      <span ref={portal.probeRef} style={{ display: "none" }} aria-hidden="true" />
      <BasePopover.Root
        open={Boolean(trigger)}
        modal={false}
        onOpenChange={(open) => {
          if (!open) setTrigger(null);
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
                aria-label={t("wiki.mention.menuAria")}
                className="tone-focus w-80 rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-popover)] p-1.5 text-[var(--tone-ink)] shadow-[var(--tone-shadow-lg)]"
              >
                <div className="flex items-center justify-between gap-2 px-2 py-1 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                  <span className="inline-flex items-center gap-1.5">
                    <Search
                      className="h-3 w-3"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {t("wiki.mention.title")}
                  </span>
                  {trigger?.isStandaloneLine && (
                    <span className="text-[var(--tone-ink-faint)]">
                      {t("wiki.mention.cardHint")}
                    </span>
                  )}
                </div>
                <div className="tone-scrollbar max-h-64 space-y-0.5 overflow-y-auto">
                  {loading ? (
                    <div className="px-2 py-3 text-center text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      {t("common.loading")}
                    </div>
                  ) : items.length === 0 ? (
                    <div className="px-2 py-3 text-center text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      {t("wiki.mention.empty")}
                    </div>
                  ) : (
                    items.map((item, idx) => (
                      <div
                        key={`${item.uri}-${idx}`}
                        className={toneCn(
                          "flex items-center justify-between gap-1.5 rounded-[var(--tone-radius-sm)] px-2 py-1.5 transition-colors",
                          idx === selectedIndex
                            ? "bg-[var(--tone-bg-hover)] text-[var(--tone-ink)]"
                            : "text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-subtle)]",
                        )}
                        onMouseEnter={() => setSelectedIndex(idx)}
                      >
                        <button
                          type="button"
                          onMouseDown={(e) => {
                            e.preventDefault();
                            insertResource(item, false);
                          }}
                          className="tone-focus flex min-w-0 flex-1 items-center gap-2 rounded-[var(--tone-radius-sm)] text-left text-[length:var(--tone-text-xs)]"
                        >
                          <FileText
                            className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                          <span className="truncate font-medium text-[var(--tone-ink)]">
                            {item.title}
                          </span>
                          <ToneBadge tone="neutral" className="shrink-0">
                            {formatEntityKind(item.type, t)}
                          </ToneBadge>
                        </button>
                        {trigger?.isStandaloneLine && (
                          <button
                            type="button"
                            aria-label={t("wiki.mention.insertCard")}
                            title={t("wiki.mention.insertCard")}
                            onMouseDown={(e) => {
                              e.preventDefault();
                              insertResource(item, true);
                            }}
                            className="tone-focus tone-touch-target shrink-0 rounded-[var(--tone-radius-sm)] p-1 text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-surface)] hover:text-[var(--tone-ink)]"
                          >
                            <Link2
                              className="h-3.5 w-3.5"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          </button>
                        )}
                      </div>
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

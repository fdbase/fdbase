import { $convertFromMarkdownString, $convertToMarkdownString } from "@lexical/markdown";
import { CheckListPlugin } from "@lexical/react/LexicalCheckListPlugin";
import { LexicalComposer } from "@lexical/react/LexicalComposer";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { ContentEditable } from "@lexical/react/LexicalContentEditable";
import { LexicalErrorBoundary } from "@lexical/react/LexicalErrorBoundary";
import { HistoryPlugin } from "@lexical/react/LexicalHistoryPlugin";
import { LinkPlugin } from "@lexical/react/LexicalLinkPlugin";
import { ListPlugin } from "@lexical/react/LexicalListPlugin";
import { MarkdownShortcutPlugin } from "@lexical/react/LexicalMarkdownShortcutPlugin";
import { OnChangePlugin } from "@lexical/react/LexicalOnChangePlugin";
import { RichTextPlugin } from "@lexical/react/LexicalRichTextPlugin";
import { TabIndentationPlugin } from "@lexical/react/LexicalTabIndentationPlugin";
import { TablePlugin } from "@lexical/react/LexicalTablePlugin";
import {
  $deleteTableColumnAtSelection,
  $deleteTableRowAtSelection,
  $getTableCellNodeFromLexicalNode,
  $insertTableColumnAtSelection,
  $insertTableRowAtSelection,
} from "@lexical/table";
import {
  $getSelection,
  $insertNodes,
  $isRangeSelection,
  type EditorState,
  FORMAT_TEXT_COMMAND,
  type LexicalEditor,
} from "lexical";
import {
  Bold,
  Code,
  Columns3,
  ImagePlus,
  Italic,
  ListTree,
  Minus,
  Plus,
  Rows3,
  Strikethrough,
} from "lucide-react";
import {
  type ClipboardEvent,
  type DragEvent,
  type FocusEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { api } from "@/api";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { ToneSegmentedControl } from "@/components/ui/segmented-control";
import { ToneTextarea } from "@/components/ui/textarea";
import { toneToast } from "@/components/ui/toaster";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { isImeComposing } from "@/lib/tone-runtime";
import { DEFAULT_UPLOAD_PART_SIZE, computeUploadChunkPlan } from "./spaces-view-helpers";
import {
  $createWikiImageNode,
  WIKI_EDITOR_NODES,
  WIKI_MARKDOWN_TRANSFORMERS,
  type WikiHeadingItem,
  buildWikiAssetPath,
  extractMarkdownHeadings,
} from "./wiki-nodes-core";
import { WikiMentionPopover } from "./WikiMentionPopover";
import { ensureWikiNodeRenderersRegistered, setWikiNavigateHandler } from "./WikiNodeRenderers";
import { WikiSlashMenu } from "./WikiSlashMenu";
import { WikiTocSidebar } from "./WikiTocSidebar";

ensureWikiNodeRenderersRegistered();

export const WIKI_MARKDOWN_SYNC_DEBOUNCE_MS = 200;
export const WIKI_TOC_DEBOUNCE_MS = 200;

const WIKI_LEXICAL_THEME = {
  paragraph: "my-1.5 text-[length:var(--tone-text-sm)] leading-relaxed text-[var(--tone-ink)]",
  heading: {
    h1: "mt-5 mb-2.5 text-[length:var(--tone-text-xl)] font-semibold tracking-tight text-[var(--tone-ink)]",
    h2: "mt-4 mb-2 text-[length:var(--tone-text-lg)] font-semibold tracking-tight text-[var(--tone-ink)]",
    h3: "mt-3.5 mb-1.5 text-[length:var(--tone-text-base)] font-semibold text-[var(--tone-ink)]",
  },
  quote: "my-2 border-l-2 border-[var(--tone-border)] pl-3 italic text-[var(--tone-ink-secondary)]",
  list: {
    ul: "my-1.5 list-disc pl-6 space-y-1 text-[length:var(--tone-text-sm)]",
    ol: "my-1.5 list-decimal pl-6 space-y-1 text-[length:var(--tone-text-sm)]",
    checklist: "my-1.5 list-none pl-1 space-y-1 text-[length:var(--tone-text-sm)]",
    listitem: "leading-relaxed",
    listitemChecked: "line-through text-[var(--tone-ink-muted)]",
    listitemUnchecked: "text-[var(--tone-ink)]",
  },
  code: "my-2 block overflow-x-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-3 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]",
  link: "text-[var(--tone-accent)] underline underline-offset-2 hover:text-[var(--tone-accent-hover)]",
  table:
    "my-2.5 w-full border-collapse border border-[var(--tone-border)] text-[length:var(--tone-text-sm)]",
  tableRow: "border-b border-[var(--tone-border-subtle)]",
  tableCell: "border border-[var(--tone-border-subtle)] px-2.5 py-1.5 align-top",
  tableCellHeader:
    "border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-2.5 py-1.5 font-semibold text-left",
  text: {
    bold: "font-semibold",
    italic: "italic",
    strikethrough: "line-through",
    code: "rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] px-1 py-0.5 font-mono text-[length:var(--tone-text-xs)]",
  },
};

async function computeFileHashHex(file: File): Promise<string> {
  try {
    if (typeof crypto !== "undefined" && crypto.subtle?.digest) {
      const buf = await file.arrayBuffer();
      const digest = await crypto.subtle.digest("SHA-256", buf);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    }
  } catch {
    // Fallback below when WebCrypto subtle is unavailable.
  }
  return `${Date.now().toString(16)}${file.size.toString(16)}`.padEnd(16, "0");
}

function WikiEditorBridgePlugin({
  editorRef,
  onTablePresenceChange,
}: {
  editorRef: React.MutableRefObject<LexicalEditor | null>;
  onTablePresenceChange: (inTable: boolean) => void;
}) {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    editorRef.current = editor;
    return () => {
      if (editorRef.current === editor) editorRef.current = null;
    };
  }, [editor, editorRef]);

  useEffect(() => {
    return editor.registerUpdateListener(({ editorState }) => {
      editorState.read(() => {
        const sel = $getSelection();
        if (!$isRangeSelection(sel)) {
          onTablePresenceChange(false);
          return;
        }
        const cell = $getTableCellNodeFromLexicalNode(sel.anchor.getNode());
        onTablePresenceChange(Boolean(cell));
      });
    });
  }, [editor, onTablePresenceChange]);

  return null;
}

export interface WikiEditorShellProps {
  spaceSlug: string;
  relPath: string;
  value: string;
  onChange: (nextMarkdown: string) => void;
  onSave: () => Promise<void>;
  isDirty: boolean;
  saving: boolean;
  onNavigateUri?: FdbNavigateHandler;
}

export function WikiEditorShell({
  spaceSlug,
  relPath,
  value,
  onChange,
  onSave,
  isDirty,
  saving,
  onNavigateUri,
}: WikiEditorShellProps) {
  const { t } = useI18n();
  const [editorMode, setEditorMode] = useState<"visual" | "source">("visual");
  const [showToc, setShowToc] = useState(true);
  const [activeHeadingId, setActiveHeadingId] = useState<string | null>(null);
  const [inTable, setInTable] = useState(false);
  const [uploadingImage, setUploadingImage] = useState(false);

  const [headings, setHeadings] = useState<WikiHeadingItem[]>(() => extractMarkdownHeadings(value));

  const shellRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<LexicalEditor | null>(null);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const editorModeRef = useRef<"visual" | "source">(editorMode);
  const valueRef = useRef<string>(value);
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSave);
  const isDirtyRef = useRef(isDirty);
  const savingRef = useRef(saving);
  const lastEmittedMdRef = useRef<string>(value);
  const prevValuePropRef = useRef<string>(value);
  const prevRelPathRef = useRef<string>(relPath);
  const lastTocSourceRef = useRef<string>(value);
  const pendingEditorStateRef = useRef<EditorState | null>(null);
  const serializeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tocTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isComposingRef = useRef<boolean>(false);
  const [composerKey, setComposerKey] = useState(0);

  useEffect(() => {
    editorModeRef.current = editorMode;
    valueRef.current = value;
    onChangeRef.current = onChange;
    onSaveRef.current = onSave;
    isDirtyRef.current = isDirty;
    savingRef.current = saving;
  }, [editorMode, isDirty, onChange, onSave, saving, value]);

  useEffect(() => {
    setWikiNavigateHandler(onNavigateUri);
    return () => setWikiNavigateHandler(undefined);
  }, [onNavigateUri]);

  const clearSerializeTimer = useCallback(() => {
    if (serializeTimerRef.current !== null) {
      clearTimeout(serializeTimerRef.current);
      serializeTimerRef.current = null;
    }
  }, []);

  const clearTocTimer = useCallback(() => {
    if (tocTimerRef.current !== null) {
      clearTimeout(tocTimerRef.current);
      tocTimerRef.current = null;
    }
  }, []);

  const syncHeadingsNow = useCallback(
    (markdown: string) => {
      clearTocTimer();
      if (markdown === lastTocSourceRef.current) return;
      lastTocSourceRef.current = markdown;
      setHeadings(extractMarkdownHeadings(markdown));
    },
    [clearTocTimer],
  );

  const scheduleTocSync = useCallback(
    (markdown: string) => {
      if (markdown === lastTocSourceRef.current) {
        clearTocTimer();
        return;
      }
      clearTocTimer();
      tocTimerRef.current = setTimeout(() => {
        tocTimerRef.current = null;
        if (markdown === lastTocSourceRef.current) return;
        lastTocSourceRef.current = markdown;
        setHeadings(extractMarkdownHeadings(markdown));
      }, WIKI_TOC_DEBOUNCE_MS);
    },
    [clearTocTimer],
  );

  const flushPendingMarkdown = useCallback(
    (opts?: {
      forceReadEditor?: boolean;
      updateToc?: boolean;
    }): { markdown: string; changed: boolean } => {
      clearSerializeTimer();
      const editorState = opts?.forceReadEditor
        ? (editorRef.current?.getEditorState() ?? pendingEditorStateRef.current)
        : pendingEditorStateRef.current;
      pendingEditorStateRef.current = null;
      if (!editorState) {
        return { markdown: lastEmittedMdRef.current, changed: false };
      }
      let md = lastEmittedMdRef.current;
      editorState.read(() => {
        md = $convertToMarkdownString(WIKI_MARKDOWN_TRANSFORMERS);
      });
      const changed = md !== lastEmittedMdRef.current;
      if (changed) {
        lastEmittedMdRef.current = md;
        onChangeRef.current(md);
      }
      if (opts?.updateToc !== false) {
        syncHeadingsNow(md);
      }
      return { markdown: md, changed };
    },
    [clearSerializeTimer, syncHeadingsNow],
  );

  const scheduleLexicalFlush = useCallback(
    (forceReadEditor = false) => {
      clearSerializeTimer();
      serializeTimerRef.current = setTimeout(() => {
        serializeTimerRef.current = null;
        if (isComposingRef.current) return;
        flushPendingMarkdown({ forceReadEditor });
      }, WIKI_MARKDOWN_SYNC_DEBOUNCE_MS);
    },
    [clearSerializeTimer, flushPendingMarkdown],
  );

  // Flush any pending visual edits synchronously on unmount and clean up all timers.
  useEffect(() => {
    return () => {
      clearTocTimer();
      flushPendingMarkdown({ updateToc: false });
    };
  }, [clearTocTimer, flushPendingMarkdown]);

  // Reset pending timers when switching files, or sync external value updates
  // (e.g. conflict resolved with server copy) into Lexical directly.
  useEffect(() => {
    if (relPath !== prevRelPathRef.current) {
      prevRelPathRef.current = relPath;
      prevValuePropRef.current = value;
      lastEmittedMdRef.current = value;
      isComposingRef.current = false;
      clearSerializeTimer();
      pendingEditorStateRef.current = null;
      syncHeadingsNow(value);
      return;
    }

    const valueChanged = value !== prevValuePropRef.current;
    prevValuePropRef.current = value;
    if (!valueChanged) return;

    if (value !== lastEmittedMdRef.current) {
      lastEmittedMdRef.current = value;
      clearSerializeTimer();
      pendingEditorStateRef.current = null;
      if (editorModeRef.current === "visual" && editorRef.current) {
        editorRef.current.update(() => {
          $convertFromMarkdownString(value.replace(/\r\n?/g, "\n"), WIKI_MARKDOWN_TRANSFORMERS);
        });
      }
      syncHeadingsNow(value);
      return;
    }

    scheduleTocSync(value);
  }, [clearSerializeTimer, relPath, scheduleTocSync, syncHeadingsNow, value]);

  // Ensure Cmd/Ctrl+S always synchronously flushes pending debounced edits before saving.
  useEffect(() => {
    const handleGlobalSaveShortcut = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (!((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s")) return;
      const target = e.target as Node | null;
      const insideShell = Boolean(shellRef.current && target && shellRef.current.contains(target));
      if (
        !insideShell &&
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      if (editorModeRef.current === "visual") {
        const { changed } = flushPendingMarkdown({ forceReadEditor: true });
        if ((isDirtyRef.current || changed) && !savingRef.current) {
          void onSaveRef.current();
        }
      } else {
        syncHeadingsNow(valueRef.current);
        if (isDirtyRef.current && !savingRef.current) {
          void onSaveRef.current();
        }
      }
    };
    window.addEventListener("keydown", handleGlobalSaveShortcut, { capture: true });
    return () => window.removeEventListener("keydown", handleGlobalSaveShortcut, { capture: true });
  }, [flushPendingMarkdown, syncHeadingsNow]);

  const handleLexicalChange = useCallback(
    (editorState: EditorState) => {
      pendingEditorStateRef.current = editorState;
      if (isComposingRef.current) {
        clearSerializeTimer();
        return;
      }
      scheduleLexicalFlush();
    },
    [clearSerializeTimer, scheduleLexicalFlush],
  );

  const handleVisualCompositionStart = useCallback(() => {
    isComposingRef.current = true;
    clearSerializeTimer();
  }, [clearSerializeTimer]);

  const handleVisualCompositionEnd = useCallback(() => {
    isComposingRef.current = false;
    if (pendingEditorStateRef.current || editorRef.current) {
      scheduleLexicalFlush(true);
    }
  }, [scheduleLexicalFlush]);

  const handleVisualBlur = useCallback(
    (e: FocusEvent<HTMLDivElement>) => {
      const nextFocused = e.relatedTarget as Node | null;
      if (nextFocused && e.currentTarget.contains(nextFocused)) {
        return;
      }
      isComposingRef.current = false;
      flushPendingMarkdown({ forceReadEditor: true });
    },
    [flushPendingMarkdown],
  );

  const handleModeSwitch = useCallback(
    (nextMode: "visual" | "source") => {
      if (nextMode === editorMode) return;
      if (nextMode === "source") {
        isComposingRef.current = false;
        flushPendingMarkdown({ forceReadEditor: true });
      } else {
        clearSerializeTimer();
        pendingEditorStateRef.current = null;
        lastEmittedMdRef.current = value;
        syncHeadingsNow(value);
        setComposerKey((k) => k + 1);
      }
      editorModeRef.current = nextMode;
      setEditorMode(nextMode);
    },
    [clearSerializeTimer, editorMode, flushPendingMarkdown, syncHeadingsNow, value],
  );

  const uploadAndInsertImages = useCallback(
    async (files: File[]) => {
      const imageFiles = files.filter((f) => f.type.startsWith("image/"));
      if (imageFiles.length === 0 || uploadingImage) return;
      setUploadingImage(true);
      try {
        let workingMd = value;
        let sourceUpdated = false;
        for (const file of imageFiles) {
          const hashHex = await computeFileHashHex(file);
          const assetRelPath = buildWikiAssetPath(relPath, file.name || "image.png", hashHex);
          const initRes = await api.initUpload(spaceSlug, {
            path: assetRelPath,
            size_bytes: file.size,
            mime_type: file.type || "image/png",
          });
          const plan = computeUploadChunkPlan(
            file.size,
            initRes.part_size,
            DEFAULT_UPLOAD_PART_SIZE,
          );
          for (const range of plan.ranges) {
            const chunk = file.slice(range.start, range.end);
            await api.uploadPart(spaceSlug, initRes.upload_id, range.partIndex, chunk);
          }
          await api.completeUpload(spaceSlug, initRes.upload_id);
          const imgUrl = api.getDownloadUrl(spaceSlug, assetRelPath);
          const alt = file.name.replace(/\.[^.]+$/, "") || t("wiki.image.defaultAlt");

          if (editorMode === "visual" && editorRef.current) {
            editorRef.current.update(
              () => {
                $insertNodes([$createWikiImageNode(imgUrl, alt)]);
              },
              { discrete: true },
            );
          } else {
            workingMd = `${workingMd}\n![${alt}](${imgUrl})\n`;
            sourceUpdated = true;
          }
        }
        if (sourceUpdated) {
          lastEmittedMdRef.current = workingMd;
          onChange(workingMd);
        } else if (editorMode === "visual" && editorRef.current) {
          flushPendingMarkdown({ forceReadEditor: true });
        }
        toneToast.success(t("wiki.image.uploaded"));
      } catch (err) {
        toneToast.error(formatHumanError(err, t, "vault.uploadFailed").message);
      } finally {
        setUploadingImage(false);
      }
    },
    [editorMode, flushPendingMarkdown, onChange, relPath, spaceSlug, t, uploadingImage, value],
  );

  const handleDrop = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      const files = Array.from(e.dataTransfer?.files ?? []);
      if (files.some((f) => f.type.startsWith("image/"))) {
        e.preventDefault();
        void uploadAndInsertImages(files);
      }
    },
    [uploadAndInsertImages],
  );

  const handlePaste = useCallback(
    (e: ClipboardEvent<HTMLDivElement>) => {
      const files = Array.from(e.clipboardData?.files ?? []);
      if (files.some((f) => f.type.startsWith("image/"))) {
        e.preventDefault();
        void uploadAndInsertImages(files);
      }
    },
    [uploadAndInsertImages],
  );

  const handleSelectHeading = useCallback((item: WikiHeadingItem, idx: number) => {
    setActiveHeadingId(item.id);
    const root = surfaceRef.current;
    if (!root) return;
    const domHeadings = root.querySelectorAll("h1, h2, h3");
    const target = domHeadings[idx];
    if (target) {
      const prefersReduced =
        typeof window !== "undefined" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      target.scrollIntoView({ behavior: prefersReduced ? "auto" : "smooth", block: "start" });
    }
  }, []);

  const runTableAction = useCallback((action: "addRow" | "delRow" | "addCol" | "delCol") => {
    editorRef.current?.update(() => {
      if (action === "addRow") $insertTableRowAtSelection(true);
      else if (action === "delRow") $deleteTableRowAtSelection();
      else if (action === "addCol") $insertTableColumnAtSelection(true);
      else $deleteTableColumnAtSelection();
    });
  }, []);

  const initialConfig = useMemo(
    () => ({
      namespace: "fdbase-wiki-editor",
      theme: WIKI_LEXICAL_THEME,
      nodes: WIKI_EDITOR_NODES,
      editorState: () => {
        $convertFromMarkdownString(value.replace(/\r\n?/g, "\n"), WIKI_MARKDOWN_TRANSFORMERS);
      },
      onError: (err: Error) => {
        console.error("[WikiEditor]", err);
      },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentionally keyed by composerKey + relPath
    [composerKey, relPath],
  );

  return (
    <div
      ref={shellRef}
      className="flex min-h-[420px] min-w-0 flex-1 flex-col gap-2.5"
      onDrop={handleDrop}
      onDragOver={(e) => {
        if (Array.from(e.dataTransfer?.types ?? []).includes("Files")) {
          e.preventDefault();
        }
      }}
      onPaste={handlePaste}
    >
      {/* Minimal Wiki Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)]/50 px-2.5 py-1.5">
        <div className="flex flex-wrap items-center gap-1">
          <ToneSegmentedControl<"visual" | "source">
            size="sm"
            aria-label={t("wiki.mode.aria")}
            value={editorMode}
            onChange={handleModeSwitch}
            options={[
              { value: "visual", label: t("wiki.mode.visual") },
              { value: "source", label: t("wiki.mode.source") },
            ]}
          />

          {editorMode === "visual" && (
            <>
              <ToneButton
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t("wiki.toolbar.bold")}
                onClick={() => editorRef.current?.dispatchCommand(FORMAT_TEXT_COMMAND, "bold")}
              >
                <Bold className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </ToneButton>
              <ToneButton
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t("wiki.toolbar.italic")}
                onClick={() => editorRef.current?.dispatchCommand(FORMAT_TEXT_COMMAND, "italic")}
              >
                <Italic
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              </ToneButton>
              <ToneButton
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t("wiki.toolbar.strike")}
                onClick={() =>
                  editorRef.current?.dispatchCommand(FORMAT_TEXT_COMMAND, "strikethrough")
                }
              >
                <Strikethrough
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              </ToneButton>
              <ToneButton
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t("wiki.toolbar.code")}
                onClick={() => editorRef.current?.dispatchCommand(FORMAT_TEXT_COMMAND, "code")}
              >
                <Code className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </ToneButton>
            </>
          )}

          {editorMode === "visual" && inTable && (
            <div className="ml-1 flex items-center gap-0.5 border-l border-[var(--tone-border)] pl-1.5">
              <ToneButton
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => runTableAction("addRow")}
                aria-label={t("wiki.table.addRow")}
                title={t("wiki.table.addRow")}
              >
                <Plus className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                <Rows3 className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </ToneButton>
              <ToneButton
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => runTableAction("delRow")}
                aria-label={t("wiki.table.delRow")}
                title={t("wiki.table.delRow")}
              >
                <Minus className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                <Rows3 className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </ToneButton>
              <ToneButton
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => runTableAction("addCol")}
                aria-label={t("wiki.table.addCol")}
                title={t("wiki.table.addCol")}
              >
                <Plus className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                <Columns3 className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </ToneButton>
              <ToneButton
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => runTableAction("delCol")}
                aria-label={t("wiki.table.delCol")}
                title={t("wiki.table.delCol")}
              >
                <Minus className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                <Columns3 className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </ToneButton>
            </div>
          )}
        </div>

        <div className="flex items-center gap-1">
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(e) => {
              const selected = Array.from(e.target.files ?? []);
              e.target.value = "";
              void uploadAndInsertImages(selected);
            }}
          />
          <ToneButton
            type="button"
            variant="ghost"
            size="xs"
            loading={uploadingImage}
            onClick={() => fileInputRef.current?.click()}
          >
            <ImagePlus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            <span>{t("wiki.toolbar.uploadImage")}</span>
          </ToneButton>
          {headings.length > 0 && (
            <ToneButton
              type="button"
              variant={showToc ? "secondary" : "ghost"}
              size="icon-sm"
              aria-label={t("wiki.toc.toggle")}
              aria-pressed={showToc}
              onClick={() => setShowToc((v) => !v)}
            >
              <ListTree
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            </ToneButton>
          )}
        </div>
      </div>

      {/* Editor Body + Right Floating TOC */}
      <div className="flex min-h-0 min-w-0 flex-1 gap-4">
        <div ref={surfaceRef} className="min-w-0 flex-1">
          {editorMode === "source" ? (
            <ToneTextarea
              value={value}
              onChange={(e) => {
                lastEmittedMdRef.current = e.target.value;
                onChange(e.target.value);
              }}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                  e.preventDefault();
                  e.stopPropagation();
                  e.nativeEvent.stopPropagation();
                  syncHeadingsNow(value);
                  if (isDirty && !saving) void onSave();
                }
              }}
              rows={20}
              aria-label={t("vault.editorAria")}
              className="tone-scrollbar min-h-[380px] w-full flex-1 resize-y font-mono! leading-relaxed sm:text-[length:var(--tone-text-sm)]"
            />
          ) : (
            <LexicalComposer key={`${relPath}-${composerKey}`} initialConfig={initialConfig}>
              <div
                className="relative min-h-[380px] rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-4 py-3"
                onBlur={handleVisualBlur}
                onCompositionStart={handleVisualCompositionStart}
                onCompositionEnd={handleVisualCompositionEnd}
              >
                <RichTextPlugin
                  contentEditable={
                    <ContentEditable
                      aria-label={t("vault.editorAria")}
                      className="tone-scrollbar tone-focus min-h-[350px] max-h-[540px] overflow-y-auto"
                    />
                  }
                  placeholder={
                    <div className="pointer-events-none absolute top-3 left-4 select-none text-[length:var(--tone-text-sm)] text-[var(--tone-ink-faint)]">
                      {t("wiki.placeholder")}
                    </div>
                  }
                  ErrorBoundary={LexicalErrorBoundary}
                />
                <HistoryPlugin />
                <ListPlugin />
                <CheckListPlugin />
                <LinkPlugin />
                <TablePlugin />
                <TabIndentationPlugin />
                <MarkdownShortcutPlugin transformers={WIKI_MARKDOWN_TRANSFORMERS} />
                <OnChangePlugin onChange={handleLexicalChange} ignoreSelectionChange />
                <WikiEditorBridgePlugin editorRef={editorRef} onTablePresenceChange={setInTable} />
                <WikiSlashMenu onTriggerImageUpload={() => fileInputRef.current?.click()} />
                <WikiMentionPopover spaceSlug={spaceSlug} />
              </div>
            </LexicalComposer>
          )}
        </div>

        {showToc && headings.length > 0 && (
          <WikiTocSidebar
            headings={headings}
            activeId={activeHeadingId}
            onSelectHeading={handleSelectHeading}
          />
        )}
      </div>
    </div>
  );
}

export default WikiEditorShell;

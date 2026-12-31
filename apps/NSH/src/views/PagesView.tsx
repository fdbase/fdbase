/**
 * PagesView & PageEditorCanvas — Notion-grade low-friction pure-Markdown editor wired to real `/api/v1/kb/*`.
 *
 * Features (ADR-0005 Phase 1):
 * - Reusable `PageEditorCanvas` export (`hideSidebar` embeds right canvas + outline drawer into unified WorkspaceView)
 * - `/` Slash command menu (H1/H2/H3, lists, task list, blockquote, code block, divider, table, `fdb-embed`)
 * - Native `RichEditor` `bubbleMenu` floating selection format bar (B/I/S/Code/Link + H1/H2/Paragraph)
 * - `[[` WikiLink autocomplete popup with keyboard navigation (`↑`/`↓`/`Enter`/`Esc`)
 * - One-click instant create & write (`+` / `⌘N` creates "未命名文档" and auto-focuses title input; Enter jumps to body)
 * - Top-bar breadcrumbs, width-locked save status, clickable outline scroll-to-section, `onPasteFiles` upload/insert
 */
import { cleanup, Clipboard, computed, effect, type InputRef, type JSX, keymap, signal, Storage, Text, View } from "nsh";
import {
  Button,
  CodeBlockHighlight,
  createRichEditor,
  exitSuggestion,
  Input,
  RichEditor,
  type RichEditorPastedFiles,
  RichEditorPlugin,
  type RichEditorRef,
  type RichEditorSelection,
  type RichEditorSession,
  RichImage,
  RichLink,
  type RichNodeJSON,
  type RichRange,
  setLink,
  setNode,
  setSuggestionOpen,
  StarterKit,
  suggestion,
  TableKit,
  TaskList,
  toggleMark,
  toggleNode,
  Tree,
  type TreeEntry,
  type TreeItem,
  unsetLink,
} from "nsh/base";
import { apiClient } from "../lib/api";
import { t } from "../lib/i18n";
import {
  activeRouteParams,
  activeSpaceId,
  dataRefreshTick,
  newItemRequest,
  pushToast,
  toastUndo,
  typographyPrefs,
} from "../lib/store";
import type { KbNode } from "../lib/types";
import { resolveMonoFontFamily } from "../lib/typography";
import {
  animateLayout,
  G2,
  MOTION,
  ToneButton,
  ToneDialog,
  ToneEmpty,
  ToneIcon,
  ToneInput,
  ToneSheet,
  ToneTooltip,
} from "../ui";
import {
  applyWikiLinkCompletion,
  type BlockTurnIntoTarget,
  type BreadcrumbSegment,
  buildNodeBreadcrumbs,
  buildPastedFileMarkdown,
  deleteBlock,
  detectWikiLinkInSession,
  type DocHeadingPosition,
  duplicateBlock,
  EMPTY_SELECTION_FORMAT,
  executeSlashCommand,
  extractFdbEmbeds,
  extractHeadingPositionsFromDoc,
  type FdbEmbedItem,
  filterSlashCommands,
  filterWikiLinkCandidates,
  getSessionMarkdown,
  insertBlockBelowWithSlash,
  isImageMime,
  jumpToHeadingPosition,
  listTopLevelBlocks,
  moveBlockDown,
  moveBlockUp,
  parseLocalFileUri,
  readSelectionFormatState,
  resolveActiveTopLevelBlock,
  type SelectionFormatState,
  shouldShowBubbleMenu,
  type SlashCommandDef,
  type SlashCommandId,
  type TopLevelBlockInfo,
  turnBlockInto,
  type WikiLinkCandidate,
  type WikiLinkTriggerMatch,
} from "./workspace/editor/editorHelpers";
import { chromeCopy } from "./workspace/chrome/chromeI18n";
import {
  type ChromeBreadcrumb,
  type PageChromeMeta,
  WorkspacePageChrome,
} from "./workspace/chrome/WorkspacePageChrome";
import { BlockSideHandles } from "./workspace/editor/BlockSideHandles";
import { editorCopy, formatEditorText } from "./workspace/editor/editorI18n";
import { SelectionBubbleBar } from "./workspace/editor/SelectionBubbleBar";
import { SlashMenu } from "./workspace/editor/SlashMenu";
import { WikiLinkPopup } from "./workspace/editor/WikiLinkPopup";
import {
  buildKbTreeItems,
  extractMarkdownHeadings,
  extractWikiLinks,
  findBacklinks,
  flattenKbNodes,
  type PageBacklink,
} from "./workspace/workspaceData";

type SaveStatus = "saved" | "dirty" | "saving";

export interface PageEditorCanvasProps {
  pageId?: string | null;
  hideSidebar?: boolean;
  onSelectPageId?: (id: string) => void;
  onOpenEmbedUri?: (uri: string) => void;
  /** Optional external node chrome metadata (passed by unified WorkspaceView). */
  nodeMeta?: PageChromeMeta | null;
  /** Optional external breadcrumbs (passed by unified WorkspaceView). */
  externalBreadcrumbs?: ChromeBreadcrumb[] | null;
  onExternalBreadcrumbPress?: (id: string) => void;
  /** Fires whenever icon, cover, cover position, or pin state changes. */
  onUpdateNodeMeta?: (patch: {
    icon?: string | null;
    cover_url?: string | null;
    cover_position?: number;
    is_pinned?: boolean;
  }) => void;
  onDuplicatePage?: () => void;
  onDeletePage?: () => void;
}

function pageChromeStorageKey(pageId: string): string {
  return `fdbase.page.chrome.${pageId}`;
}

const SLASH_SUGGESTION_KEY = "slash";

function createPageRichSession(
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
      ...extraPlugins,
    ],
  });
}

export function PageEditorCanvas(props: PageEditorCanvasProps): JSX.Element {
  const allNodes = signal<KbNode[]>([]);
  const loading = signal<boolean>(true);
  const selectedPageId = signal<string | null>(null);
  const selectedFolderId = signal<string | null>(null);
  const expandedIds = signal<string[]>([]);

  // On-demand search toggle & per-field controlled signals (#7538)
  const searchOpen = signal<boolean>(false);
  const treeSearchRaw = signal<string>("");
  const treeSearchCommitted = signal<string>("");
  const pageTitle = signal<string>("");
  const markdownMirror = signal<string>("");
  const docSnapshot = signal<RichNodeJSON | null>(null);
  const saveStatus = signal<SaveStatus>("saved");
  const editorComposing = signal<boolean>(false);
  const outlineDrawerOpen = signal<boolean>(false);
  const creatingPage = signal<boolean>(false);

  // Slash command menu signals
  const slashActive = signal<boolean>(false);
  const slashQuery = signal<string>("");
  const slashRange = signal<RichRange | null>(null);
  const slashActiveIndex = signal<number>(0);
  const slashPosition = signal<{ top: number; left: number }>({ top: 44, left: 16 });

  // WikiLink `[[` autocomplete signals
  const wikiTrigger = signal<WikiLinkTriggerMatch | null>(null);
  const wikiActiveIndex = signal<number>(0);
  const wikiPosition = signal<{ top: number; left: number }>({ top: 44, left: 16 });

  // Selection bubble bar format state
  const selectionFormat = signal<SelectionFormatState>(EMPTY_SELECTION_FORMAT);

  // Notion block side handles (`+` / `⋮⋮`) tracking in `RichEditor.contentLayer`
  const activeBlock = signal<TopLevelBlockInfo | null>(null);
  const totalBlocks = signal<number>(1);
  const blockHandleTop = signal<number>(4);
  const hoveredBlockPos = signal<number | null>(null);

  // Local fallback chrome state when `PagesView` runs standalone without external `nodeMeta`
  const localIcon = signal<string | null>(null);
  const localCoverUrl = signal<string | null>(null);
  const localCoverPosition = signal<number>(0.5);
  const localIsPinned = signal<boolean>(false);

  // Scroll viewport tracking for floating menus
  const editorScrollY = signal<number>(0);
  const editorViewportHeight = signal<number>(480);

  // Create Folder dialog signals (New Page is now instant, no blocking dialog)
  const createFolderDialogOpen = signal<boolean>(false);
  const createFolderName = signal<string>("");
  const createFolderError = signal<string | null>(null);
  const creatingFolder = signal<boolean>(false);

  // Rename Folder / Page dialog signals
  const renameTarget = signal<KbNode | null>(null);
  const renameName = signal<string>("");
  const renameError = signal<string | null>(null);
  const renaming = signal<boolean>(false);

  let titleInputRef: InputRef | null = null;
  let editorRef: RichEditorRef | null = null;
  let disposed = false;
  let suppressSessionSync = false;
  let lastSavedTitle = "";
  let lastSavedMarkdown = "";
  let titleComposing = false;
  let autoSaveTimer: ReturnType<typeof setTimeout> | null = null;
  let lastSlashDecoId: string | null = null;
  let lastSlashKeyCount = 0;
  let wikiDismissedRangeKey: string | null = null;
  const pendingDeleteTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const wikiKeyPlugin = new RichEditorPlugin("wikilink-keys").captureKeys(
    ["ArrowUp", "ArrowDown", "Enter", "Tab", "Escape"],
    (key) => {
      const trigger = wikiTrigger();
      if (!trigger) return false;
      if (key === "Escape") {
        wikiDismissedRangeKey = `${trigger.from}:${trigger.to}`;
        wikiTrigger.set(null);
        wikiKeyPlugin.capturing = false;
        return true;
      }
      const list = wikiCandidates();
      if (list.length === 0) return false;
      if (key === "ArrowDown") {
        wikiActiveIndex.update((i) => (i + 1) % list.length);
        return true;
      }
      if (key === "ArrowUp") {
        wikiActiveIndex.update((i) => (i - 1 + list.length) % list.length);
        return true;
      }
      if (key === "Enter" || key === "Tab") {
        const chosen = list[wikiActiveIndex()] ?? list[0];
        if (chosen) {
          handleSelectWikiCandidate(chosen);
        }
        return true;
      }
      return false;
    },
  );

  const editorSession = createPageRichSession("", [wikiKeyPlugin]);

  const computeFloatingCoords = (pos: number): { top: number; left: number } => {
    try {
      const rect = editorSession.coordsAtPos(pos) as {
        x?: number;
        y?: number;
        height?: number;
      } | null;
      if (rect && typeof rect.x === "number" && typeof rect.y === "number") {
        const relY = rect.y - editorScrollY();
        const lineH = typeof rect.height === "number" && rect.height > 0 ? rect.height : 22;
        let top = relY + lineH + 6;
        const viewportH = editorViewportHeight();
        if (top + 260 > viewportH && relY > 220) {
          top = Math.max(8, relY - 256);
        }
        const left = Math.max(8, Math.min(rect.x, 420));
        return { top: Math.max(8, top), left };
      }
    } catch {
      // Fallback before view layout completes
    }
    return { top: 44, left: 16 };
  };

  const pagesOnly = computed<KbNode[]>(() =>
    allNodes().filter((n) => n.kind === "page"),
  );

  const selectedPage = computed<KbNode | null>(() => {
    const id = selectedPageId();
    if (!id) return null;
    return allNodes().find((n) => n.id === id && n.kind === "page") ?? null;
  });

  const selectedFolder = computed<KbNode | null>(() => {
    const id = selectedFolderId();
    if (!id) return null;
    return allNodes().find((n) => n.id === id && n.kind === "folder") ?? null;
  });

  const breadcrumbs = computed<BreadcrumbSegment[]>(() =>
    buildNodeBreadcrumbs(allNodes(), selectedPage(), pageTitle()),
  );

  const effectiveIcon = computed<string | null>(() => {
    if (props.nodeMeta && props.nodeMeta.icon !== undefined) return props.nodeMeta.icon ?? null;
    return localIcon();
  });

  const effectiveCoverUrl = computed<string | null>(() => {
    if (props.nodeMeta && props.nodeMeta.coverUrl !== undefined) {
      return props.nodeMeta.coverUrl ?? null;
    }
    return localCoverUrl();
  });

  const effectiveCoverPosition = computed<number>(() => {
    if (props.nodeMeta && typeof props.nodeMeta.coverPosition === "number") {
      return props.nodeMeta.coverPosition;
    }
    return localCoverPosition();
  });

  const effectiveIsPinned = computed<boolean>(() => {
    if (props.nodeMeta && typeof props.nodeMeta.isPinned === "boolean") {
      return props.nodeMeta.isPinned;
    }
    return localIsPinned();
  });

  const chromeBreadcrumbs = computed<ChromeBreadcrumb[]>(() => {
    if (props.externalBreadcrumbs && props.externalBreadcrumbs.length > 0) {
      return props.externalBreadcrumbs;
    }
    const segs = breadcrumbs();
    return segs.map((seg, idx) => ({
      id: seg.id,
      title: seg.title,
      icon: idx === segs.length - 1 ? effectiveIcon() : null,
    }));
  });

  const loadLocalChromeMeta = async (pageId: string | null) => {
    if (!pageId) {
      localIcon.set(null);
      localCoverUrl.set(null);
      localCoverPosition.set(0.5);
      localIsPinned.set(false);
      return;
    }
    try {
      const raw = await Storage.getItem(pageChromeStorageKey(pageId));
      if (!raw) {
        localIcon.set(null);
        localCoverUrl.set(null);
        localCoverPosition.set(0.5);
        localIsPinned.set(false);
        return;
      }
      const parsed = JSON.parse(raw) as {
        icon?: string | null;
        coverUrl?: string | null;
        coverPosition?: number;
        isPinned?: boolean;
      };
      if (selectedPageId() !== pageId) return;
      localIcon.set(parsed.icon ?? null);
      localCoverUrl.set(parsed.coverUrl ?? null);
      localCoverPosition.set(typeof parsed.coverPosition === "number" ? parsed.coverPosition : 0.5);
      localIsPinned.set(Boolean(parsed.isPinned));
    } catch {
      // ignore storage errors
    }
  };

  const persistLocalChromeMeta = (
    pageId: string,
    next: { icon: string | null; coverUrl: string | null; coverPosition: number; isPinned: boolean },
  ) => {
    void Storage.setItem(pageChromeStorageKey(pageId), JSON.stringify(next)).catch(() => undefined);
  };

  const updatePageChromeMeta = (patch: {
    icon?: string | null;
    cover_url?: string | null;
    cover_position?: number;
    is_pinned?: boolean;
  }) => {
    const nextIcon = patch.icon !== undefined ? patch.icon : effectiveIcon();
    const nextCoverUrl = patch.cover_url !== undefined ? patch.cover_url : effectiveCoverUrl();
    const nextCoverPos =
      patch.cover_position !== undefined ? patch.cover_position : effectiveCoverPosition();
    const nextPinned = patch.is_pinned !== undefined ? patch.is_pinned : effectiveIsPinned();

    localIcon.set(nextIcon);
    localCoverUrl.set(nextCoverUrl);
    localCoverPosition.set(nextCoverPos);
    localIsPinned.set(nextPinned);

    const pid = selectedPageId();
    if (pid) {
      persistLocalChromeMeta(pid, {
        icon: nextIcon,
        coverUrl: nextCoverUrl,
        coverPosition: nextCoverPos,
        isPinned: nextPinned,
      });
    }
    props.onUpdateNodeMeta?.(patch);
  };

  const filteredTreeItems = computed<TreeItem[]>(() => {
    const q = treeSearchCommitted().trim().toLowerCase();
    const list = allNodes().filter((n) => n.kind === "folder" || n.kind === "page");
    if (!q) {
      return buildKbTreeItems(list, ["folder", "page"]);
    }
    return list
      .filter(
        (n) =>
          n.kind === "page" &&
          (n.title.toLowerCase().includes(q) ||
            (n.content_markdown ?? "").toLowerCase().includes(q)),
      )
      .map((n) => ({ id: n.id, label: n.title }));
  });

  const slashCommands = computed<SlashCommandDef[]>(() =>
    filterSlashCommands(slashQuery(), editorCopy()),
  );

  const wikiCandidates = computed<WikiLinkCandidate[]>(() => {
    const trigger = wikiTrigger();
    if (!trigger) return [];
    return filterWikiLinkCandidates(allNodes(), trigger.query, selectedPageId());
  });

  const bubbleMenuVisible = computed<boolean>(() =>
    shouldShowBubbleMenu(selectionFormat(), {
      editable: Boolean(selectedPage()),
      composing: editorComposing(),
      slashOpen: slashActive(),
      wikiOpen: Boolean(wikiTrigger()),
    }),
  );

  const headings = computed<DocHeadingPosition[]>(() => {
    const fromDoc = extractHeadingPositionsFromDoc(docSnapshot());
    if (fromDoc.length > 0) return fromDoc;
    return extractMarkdownHeadings(markdownMirror()).map((h, idx) => ({
      id: h.id,
      index: idx,
      level: h.level,
      text: h.text,
      pos: 0,
    }));
  });

  const wikiLinks = computed<string[]>(() =>
    extractWikiLinks(markdownMirror()),
  );

  const fdbEmbeds = computed<FdbEmbedItem[]>(() =>
    extractFdbEmbeds(markdownMirror()),
  );

  const backlinks = computed<PageBacklink[]>(() => {
    const page = selectedPage();
    if (!page) return [];
    return findBacklinks(pagesOnly(), page.title, page.id);
  });

  const refreshDocMirrors = () => {
    try {
      markdownMirror.set(getSessionMarkdown(editorSession));
      docSnapshot.set(editorSession.getJSON());
    } catch {
      // ignore if session already disposed
    }
  };

  const syncSelectionFormat = (sel?: RichEditorSelection) => {
    try {
      selectionFormat.set(readSelectionFormatState(editorSession, sel));
    } catch {
      selectionFormat.set(EMPTY_SELECTION_FORMAT);
    }
  };

  const syncActiveBlockHandle = (preferredPos?: number | null) => {
    if (disposed) return;
    try {
      const doc = editorSession.getJSON();
      const blocks = listTopLevelBlocks(doc);
      totalBlocks.set(blocks.length);
      const target = resolveActiveTopLevelBlock(
        editorSession,
        preferredPos !== undefined ? preferredPos : hoveredBlockPos(),
      );
      activeBlock.set(target);
      if (!target) return;

      let y: number | null = null;
      try {
        const rect = editorSession.nodeRect(target.pos) as { y?: number } | null;
        if (rect && typeof rect.y === "number" && Number.isFinite(rect.y)) {
          y = rect.y + 2;
        }
      } catch {
        // Fallback below
      }
      if (y === null) {
        try {
          const coords = editorSession.coordsAtPos(Math.max(1, target.pos + 1)) as {
            y?: number;
          } | null;
          if (coords && typeof coords.y === "number" && Number.isFinite(coords.y)) {
            y = coords.y;
          }
        } catch {
          // Fallback below
        }
      }
      blockHandleTop.set(y !== null ? Math.max(0, Math.round(y)) : target.index * 28 + 2);
    } catch {
      // ignore if session disposed
    }
  };

  const handleBlockAddBelow = (block: TopLevelBlockInfo) => {
    const res = insertBlockBelowWithSlash(editorSession, block, true);
    if (!res.applied) return;
    refreshDocMirrors();
    syncSelectionFormat();
    syncActiveBlockHandle();
    scheduleAutoSave();
    if (res.slashRange) {
      slashQuery.set("");
      slashRange.set(res.slashRange);
      slashActiveIndex.set(0);
      slashPosition.set(computeFloatingCoords(res.slashRange.from));
      slashActive.set(true);
    }
    editorRef?.focus();
  };

  const runBlockOperation = (op: () => boolean) => {
    if (!op()) return;
    hoveredBlockPos.set(null);
    refreshDocMirrors();
    syncSelectionFormat();
    syncActiveBlockHandle(null);
    scheduleAutoSave();
    editorRef?.focus();
  };

  const closeSlashMenu = () => {
    slashActive.set(false);
    slashQuery.set("");
    slashRange.set(null);
    slashActiveIndex.set(0);
    lastSlashDecoId = null;
    lastSlashKeyCount = 0;
  };

  const closeWikiPopup = () => {
    wikiTrigger.set(null);
    wikiActiveIndex.set(0);
    if (!disposed) {
      wikiKeyPlugin.capturing = false;
    }
  };

  const handleExecuteSlashCommand = (cmdId: SlashCommandId) => {
    const range = slashRange();
    closeSlashMenu();
    try {
      editorSession.run(exitSuggestion(SLASH_SUGGESTION_KEY));
    } catch {
      // ignore if already inactive
    }
    executeSlashCommand(editorSession, cmdId, range, { spaceId: activeSpaceId() });
    refreshDocMirrors();
    syncSelectionFormat();
    syncActiveBlockHandle();
    scheduleAutoSave();
    editorRef?.focus();
  };

  const handleSelectWikiCandidate = (candidate: WikiLinkCandidate) => {
    const trigger = wikiTrigger();
    if (!trigger) return;
    closeWikiPopup();
    wikiDismissedRangeKey = null;
    applyWikiLinkCompletion(editorSession, trigger, candidate.title);
    refreshDocMirrors();
    syncSelectionFormat();
    syncActiveBlockHandle();
    scheduleAutoSave();
    editorRef?.focus();
  };

  const syncOverlaysFromSession = () => {
    if (disposed || suppressSessionSync || editorComposing()) {
      return;
    }

    syncSelectionFormat();
    syncActiveBlockHandle();

    // 1. Sync `/` slash command suggestion state
    const slashState = editorSession.suggestion(SLASH_SUGGESTION_KEY);
    if (slashState?.active && !editorSession.isActive("codeBlock")) {
      const nextQuery = slashState.query ?? "";
      const nextDecoId = slashState.decorationId ?? null;
      const isNewSession = nextDecoId !== lastSlashDecoId || !slashActive();

      if (isNewSession) {
        lastSlashDecoId = nextDecoId;
        lastSlashKeyCount = slashState.keyCount;
        slashActiveIndex.set(0);
      } else if (nextQuery !== slashQuery()) {
        slashActiveIndex.set(0);
      }

      slashQuery.set(nextQuery);
      slashRange.set(slashState.range);
      slashPosition.set(computeFloatingCoords(slashState.range.from));
      slashActive.set(true);

      const cmds = filterSlashCommands(nextQuery, editorCopy());
      const shouldCapture = cmds.length > 0;
      if (slashState.open !== shouldCapture) {
        editorSession.run(setSuggestionOpen(shouldCapture, SLASH_SUGGESTION_KEY));
      }

      // Process newly captured navigation / confirm keys from Rust suggestion plugin
      if (!isNewSession && slashState.keyCount > lastSlashKeyCount) {
        lastSlashKeyCount = slashState.keyCount;
        const key = slashState.lastKey;
        if (cmds.length > 0) {
          if (key === "ArrowDown") {
            slashActiveIndex.update((i) => (i + 1) % cmds.length);
          } else if (key === "ArrowUp") {
            slashActiveIndex.update((i) => (i - 1 + cmds.length) % cmds.length);
          } else if (key === "Enter" || key === "Tab") {
            const target = cmds[slashActiveIndex()] ?? cmds[0];
            if (target) {
              handleExecuteSlashCommand(target.id);
              return;
            }
          }
        }
      }

      closeWikiPopup();
      return;
    }

    if (slashActive()) {
      closeSlashMenu();
    }

    // 2. Sync `[[` WikiLink autocomplete trigger
    const wikiMatch = detectWikiLinkInSession(editorSession);
    if (wikiMatch) {
      const rangeKey = `${wikiMatch.from}:${wikiMatch.to}`;
      if (rangeKey === wikiDismissedRangeKey) {
        closeWikiPopup();
        return;
      }
      const prev = wikiTrigger();
      if (!prev || prev.query !== wikiMatch.query) {
        wikiActiveIndex.set(0);
      }
      wikiTrigger.set(wikiMatch);
      wikiPosition.set(computeFloatingCoords(wikiMatch.from));
      wikiKeyPlugin.capturing = true;
    } else {
      wikiDismissedRangeKey = null;
      if (wikiTrigger()) {
        closeWikiPopup();
      }
    }
  };

  const stopTransactionListener = editorSession.on("transaction", () => {
    syncOverlaysFromSession();
  });

  cleanup(() => {
    disposed = true;
    stopTransactionListener();
    if (autoSaveTimer) clearTimeout(autoSaveTimer);
    for (const timer of pendingDeleteTimers.values()) clearTimeout(timer);
    pendingDeleteTimers.clear();
    wikiKeyPlugin.dispose();
    editorSession.dispose();
  });

  const loadPageIntoEditor = (page: KbNode | null) => {
    if (disposed) return;
    if (autoSaveTimer) {
      clearTimeout(autoSaveTimer);
      autoSaveTimer = null;
    }
    closeSlashMenu();
    closeWikiPopup();
    suppressSessionSync = true;
    try {
      if (!page) {
        lastSavedTitle = "";
        lastSavedMarkdown = "";
        pageTitle.set("");
        markdownMirror.set("");
        docSnapshot.set(null);
        editorSession.setContent("", "markdown");
        selectionFormat.set(EMPTY_SELECTION_FORMAT);
        saveStatus.set("saved");
        return;
      }
      const md = page.content_markdown ?? "";
      lastSavedTitle = page.title;
      pageTitle.set(page.title);
      editorSession.setContent(md, "markdown");
      const normalized = getSessionMarkdown(editorSession);
      lastSavedMarkdown = normalized;
      markdownMirror.set(normalized);
      docSnapshot.set(editorSession.getJSON());
      selectionFormat.set(EMPTY_SELECTION_FORMAT);
      hoveredBlockPos.set(null);
      syncActiveBlockHandle(null);
      void loadLocalChromeMeta(page.id);
      saveStatus.set("saved");
    } finally {
      setTimeout(() => {
        suppressSessionSync = false;
      }, 0);
    }
  };

  const selectPageById = (pageId: string, opts?: { notifyParent?: boolean }) => {
    if (disposed) return;
    const target = allNodes().find((n) => n.id === pageId && n.kind === "page");
    if (!target) {
      // Controlled mode: page may exist on server before local tree cache includes it
      selectedPageId.set(pageId);
      void apiClient
        .getKbNode(pageId)
        .then((detail) => {
          allNodes.update((list) =>
            list.some((n) => n.id === detail.id)
              ? list.map((n) => (n.id === detail.id ? { ...n, ...detail } : n))
              : [detail, ...list],
          );
          if (selectedPageId() === detail.id) {
            selectedFolderId.set(detail.parent_id ?? detail.folder_id ?? null);
            loadPageIntoEditor(detail);
          }
        })
        .catch(() => {});
      return;
    }

    selectedPageId.set(target.id);
    selectedFolderId.set(target.parent_id ?? target.folder_id ?? null);
    loadPageIntoEditor(target);

    if (opts?.notifyParent) {
      props.onSelectPageId?.(target.id);
    }

    if (target.content_markdown === undefined) {
      void apiClient
        .getKbNode(target.id)
        .then((detail) => {
          allNodes.update((list) =>
            list.map((n) => (n.id === detail.id ? { ...n, ...detail } : n)),
          );
          if (selectedPageId() === detail.id) {
            loadPageIntoEditor(detail);
          }
        })
        .catch(() => {});
    }
  };

  const loadSpaceTree = async (spaceId: string) => {
    loading.set(true);
    let loaded: KbNode[] = [];
    try {
      const res = await apiClient.listKbTree(spaceId);
      loaded = flattenKbNodes(res.nodes ?? []);
    } catch {
      loaded = [];
    } finally {
      loading.set(false);
    }
    allNodes.set(loaded);

    const folderIds = loaded.filter((n) => n.kind === "folder").map((n) => n.id);
    expandedIds.set(folderIds);

    // Controlled `props.pageId` takes precedence when provided
    if (props.pageId !== undefined) {
      if (props.pageId === null) {
        selectedPageId.set(null);
        loadPageIntoEditor(null);
      } else {
        selectPageById(props.pageId, { notifyParent: false });
      }
      return;
    }

    const routePageId = activeRouteParams().pageId;
    const currentId = selectedPageId();
    const targetPage =
      (routePageId ? loaded.find((n) => n.id === routePageId && n.kind === "page") : null) ??
      (currentId ? loaded.find((n) => n.id === currentId && n.kind === "page") : null) ??
      loaded.find((n) => n.kind === "page") ??
      null;
    if (targetPage) {
      selectPageById(targetPage.id, { notifyParent: false });
    } else {
      selectedPageId.set(null);
      loadPageIntoEditor(null);
    }
  };

  effect(() => {
    const spaceId = activeSpaceId();
    const _tick = dataRefreshTick();
    void Promise.resolve().then(() => loadSpaceTree(spaceId));
  });

  // React to controlled `props.pageId` changes
  effect(() => {
    const controlledId = props.pageId;
    if (controlledId === undefined) return;
    if (controlledId === null) {
      if (selectedPageId() !== null) {
        selectedPageId.set(null);
        loadPageIntoEditor(null);
      }
      return;
    }
    if (controlledId !== selectedPageId()) {
      void Promise.resolve().then(() => selectPageById(controlledId, { notifyParent: false }));
    }
  });

  // Standalone route param sync
  effect(() => {
    if (props.pageId !== undefined) return;
    const routePageId = activeRouteParams().pageId;
    if (routePageId && routePageId !== selectedPageId()) {
      const match = allNodes().find((n) => n.id === routePageId && n.kind === "page");
      if (match) {
        void Promise.resolve().then(() => selectPageById(match.id, { notifyParent: false }));
      }
    }
  });

  const handleSaveCurrentPage = async (silent = false) => {
    const current = selectedPage();
    if (!current || editorComposing() || titleComposing) return;
    if (autoSaveTimer) {
      clearTimeout(autoSaveTimer);
      autoSaveTimer = null;
    }
    const nextTitle = pageTitle().trim() || current.title;
    const nextMd = getSessionMarkdown(editorSession);
    markdownMirror.set(nextMd);
    docSnapshot.set(editorSession.getJSON());
    saveStatus.set("saving");

    try {
      const updated = await apiClient.saveKbPage(current.id, {
        title: nextTitle,
        content_markdown: nextMd,
      });
      allNodes.update((list) =>
        list.map((n) => (n.id === current.id ? { ...n, ...updated } : n)),
      );
      lastSavedTitle = nextTitle;
      lastSavedMarkdown = nextMd;
      saveStatus.set("saved");
    } catch (err) {
      saveStatus.set("dirty");
      if (!silent) {
        pushToast({
          title: err instanceof Error ? err.message : t("common.saveFailed"),
          severity: "danger",
        });
      }
    }
  };

  const scheduleAutoSave = () => {
    const currentMd = getSessionMarkdown(editorSession);
    if (
      pageTitle().trim() === lastSavedTitle.trim() &&
      currentMd.trim() === lastSavedMarkdown.trim()
    ) {
      saveStatus.set("saved");
      return;
    }
    saveStatus.set("dirty");
    if (autoSaveTimer) clearTimeout(autoSaveTimer);
    autoSaveTimer = setTimeout(() => {
      autoSaveTimer = null;
      void handleSaveCurrentPage(true);
    }, 1200);
  };

  /**
   * One-click instant document creation (zero modal dialog friction):
   * immediately creates "未命名文档" / "Untitled", opens it, and focuses the title input.
   */
  const handleInstantCreatePage = async () => {
    if (creatingPage()) return;
    creatingPage.set(true);
    const parentFolder = selectedFolderId();
    const defaultTitle = editorCopy().untitledDoc;
    try {
      const created = await apiClient.createKbNode(activeSpaceId(), {
        title: defaultTitle,
        kind: "page",
        parent_id: parentFolder,
        content_markdown: "",
      });
      animateLayout(160);
      allNodes.update((list) => [created, ...list]);
      if (parentFolder && !expandedIds().includes(parentFolder)) {
        expandedIds.update((ids) => [...ids, parentFolder]);
      }
      selectPageById(created.id, { notifyParent: true });
      setTimeout(() => {
        titleInputRef?.focus();
        titleInputRef?.setSelection(0, created.title.length);
      }, 20);
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : editorCopy().createDocFailed,
        severity: "danger",
      });
    } finally {
      creatingPage.set(false);
    }
  };

  const openCreateFolderDialog = () => {
    createFolderName.set("");
    createFolderError.set(null);
    createFolderDialogOpen.set(true);
  };

  let lastNewSeq = newItemRequest().seq;
  effect(() => {
    const req = newItemRequest();
    if (req.seq !== lastNewSeq) {
      lastNewSeq = req.seq;
      if (req.route === "pages" && !props.hideSidebar) {
        void Promise.resolve().then(() => handleInstantCreatePage());
      }
    }
  });

  keymap.bind("mod+s", () => void handleSaveCurrentPage(false), { when: "always" });
  keymap.bind(
    "escape",
    () => {
      if (slashActive()) {
        closeSlashMenu();
        editorSession.run(exitSuggestion(SLASH_SUGGESTION_KEY));
        return;
      }
      if (wikiTrigger()) {
        const trigger = wikiTrigger();
        if (trigger) {
          wikiDismissedRangeKey = `${trigger.from}:${trigger.to}`;
        }
        closeWikiPopup();
        return;
      }
      if (searchOpen()) {
        animateLayout(180);
        searchOpen.set(false);
        treeSearchRaw.set("");
        treeSearchCommitted.set("");
      }
    },
    { when: "always" },
  );

  const handleDeleteNode = (target: KbNode) => {
    const snapshot = { ...target };
    const remaining = allNodes().filter((n) => n.id !== snapshot.id);
    animateLayout(160);
    allNodes.set(remaining);
    if (snapshot.kind === "folder") {
      if (selectedFolderId() === snapshot.id) selectedFolderId.set(null);
    } else if (selectedPageId() === snapshot.id) {
      const nextPage = remaining.find((n) => n.kind === "page") ?? null;
      selectedPageId.set(nextPage?.id ?? null);
      loadPageIntoEditor(nextPage);
      if (nextPage) {
        props.onSelectPageId?.(nextPage.id);
      }
    }

    const timer = setTimeout(() => {
      pendingDeleteTimers.delete(snapshot.id);
      void apiClient.deleteKbNode(snapshot.id, snapshot.kind).catch(() => {});
    }, 6200);
    pendingDeleteTimers.set(snapshot.id, timer);

    toastUndo(t("pages.deletedToast", { title: snapshot.title }), () => {
      const pending = pendingDeleteTimers.get(snapshot.id);
      if (pending) {
        clearTimeout(pending);
        pendingDeleteTimers.delete(snapshot.id);
      }
      animateLayout(160);
      allNodes.update((list) =>
        list.some((n) => n.id === snapshot.id) ? list : [snapshot, ...list],
      );
      if (snapshot.kind === "page") {
        selectPageById(snapshot.id, { notifyParent: true });
      } else {
        selectedFolderId.set(snapshot.id);
      }
    });
  };

  const handleOpenWikiLink = async (targetTitle: string) => {
    const existing = pagesOnly().find(
      (p) => p.title.trim().toLowerCase() === targetTitle.trim().toLowerCase(),
    );
    if (existing) {
      selectPageById(existing.id, { notifyParent: true });
      outlineDrawerOpen.set(false);
      return;
    }
    try {
      const created = await apiClient.createKbNode(activeSpaceId(), {
        title: targetTitle,
        kind: "page",
        parent_id: selectedFolderId(),
        content_markdown: "",
      });
      animateLayout(160);
      allNodes.update((list) => [created, ...list]);
      selectPageById(created.id, { notifyParent: true });
      outlineDrawerOpen.set(false);
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : t("pages.wikilinkCreateFailed"),
        severity: "danger",
      });
    }
  };

  const handleConfirmCreateFolder = async () => {
    const title = createFolderName().trim();
    if (!title) {
      createFolderError.set(t("pages.enterFolderName"));
      return;
    }
    creatingFolder.set(true);
    createFolderError.set(null);
    const parentFolder = selectedFolderId();
    try {
      const created = await apiClient.createKbFolder(activeSpaceId(), title, parentFolder);
      animateLayout(160);
      allNodes.update((list) => [created, ...list]);
      if (parentFolder && !expandedIds().includes(parentFolder)) {
        expandedIds.update((ids) => [...ids, parentFolder]);
      }
      selectedFolderId.set(created.id);
      expandedIds.update((ids) => [...ids, created.id]);
      createFolderDialogOpen.set(false);
      createFolderName.set("");
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("common.createFailed");
      createFolderError.set(msg);
      pushToast({ title: msg, severity: "danger" });
    } finally {
      creatingFolder.set(false);
    }
  };

  const handleConfirmRename = async () => {
    const target = renameTarget();
    if (!target) return;
    const nextTitle = renameName().trim();
    if (!nextTitle) {
      renameError.set(t("pages.enterName"));
      return;
    }
    renaming.set(true);
    renameError.set(null);
    try {
      const updated =
        target.kind === "folder"
          ? await apiClient.updateKbFolder(target.id, { name: nextTitle })
          : await apiClient.saveKbPage(target.id, { title: nextTitle });
      animateLayout(160);
      allNodes.update((list) =>
        list.map((n) => (n.id === target.id ? { ...n, ...updated } : n)),
      );
      if (selectedPageId() === target.id) {
        pageTitle.set(updated.title);
        lastSavedTitle = updated.title;
      }
      renameTarget.set(null);
    } catch (err) {
      renameError.set(err instanceof Error ? err.message : t("common.renameFailed"));
    } finally {
      renaming.set(false);
    }
  };

  const handleJumpToHeading = (heading: DocHeadingPosition) => {
    jumpToHeadingPosition(editorSession, heading.pos, (p, opts) => {
      editorRef?.scrollToPosition(p, opts);
    });
    outlineDrawerOpen.set(false);
    editorRef?.focus();
  };

  const handlePasteFiles = async (paste: RichEditorPastedFiles) => {
    if (paste.tooLarge.length > 0) {
      const names = paste.tooLarge.map((f) => f.name).join(", ");
      pushToast({
        title: formatEditorText(editorCopy().pasteTooLarge, { names }),
        severity: "warning",
      });
    }

    const spaceId = activeSpaceId();
    const folderId = selectedFolderId();

    const insertUploadedNode = (name: string, uploadedId: string, mime?: string | null) => {
      const url = apiClient.getKbDownloadUrl(uploadedId);
      if (isImageMime(mime, name)) {
        editorSession.insertContent({
          type: "image",
          attrs: { src: url, alt: name },
        });
      } else {
        editorSession.insertContent(buildPastedFileMarkdown(name, url, mime), "markdown");
      }
      refreshDocMirrors();
      scheduleAutoSave();
      pushToast({
        title: formatEditorText(editorCopy().pasteUploaded, { name }),
        severity: "success",
      });
    };

    if (paste.files.length > 0) {
      for (const file of paste.files) {
        try {
          const blobPart = new Uint8Array(file.data);
          const uploadObj = new File([blobPart], file.name, {
            type: file.mime || "application/octet-stream",
          });
          const uploaded = await apiClient.uploadKbFile(spaceId, uploadObj, folderId);
          insertUploadedNode(file.name, uploaded.id, file.mime);
        } catch (err) {
          pushToast({
            title: err instanceof Error ? err.message : editorCopy().pasteFailed,
            severity: "danger",
          });
        }
      }
      return;
    }

    for (const uri of paste.uris) {
      const localPath = parseLocalFileUri(uri);
      if (!localPath) continue;
      const filename = localPath.split("/").pop() ?? "file";
      try {
        const uploaded = await apiClient.uploadKbLocalFile(spaceId, localPath, folderId, {
          filename,
        });
        insertUploadedNode(filename, uploaded.id, uploaded.mime_type);
      } catch (err) {
        pushToast({
          title: err instanceof Error ? err.message : editorCopy().pasteFailed,
          severity: "danger",
        });
      }
    }
  };

  const runBubbleCommand = (fn: () => void) => {
    fn();
    refreshDocMirrors();
    syncSelectionFormat();
    syncActiveBlockHandle();
    scheduleAutoSave();
    editorRef?.focus();
  };

  const renderTreeRow = (entry: TreeEntry): JSX.Element => (
    <View
      style={{ paddingLeft: 10 + entry.depth * 14 }}
      class="flex-row items-center gap-2 py-1.5 pr-2.5"
      testID={`pages-tree-item-${entry.id}`}
    >
      <View
        style={
          entry.folder
            ? {
                ...MOTION.chevron,
                transform: [
                  { rotate: expandedIds().includes(entry.id) ? "90deg" : "0deg" },
                ],
              }
            : undefined
        }
        class="items-center justify-center"
      >
        <ToneIcon
          name={entry.folder ? "chevron-right" : "file-text"}
          size={14}
          class="tint-ink-secondary"
        />
      </View>
      <Text class="text-sm flex-1 truncate text-foreground">{entry.label}</Text>
    </View>
  );

  const handleDuplicateCurrentPage = async () => {
    if (props.onDuplicatePage) {
      props.onDuplicatePage();
      return;
    }
    const current = selectedPage();
    if (!current) return;
    const nextTitle = `${pageTitle().trim() || current.title} (副本)`;
    const nextMd = getSessionMarkdown(editorSession);
    try {
      const created = await apiClient.createKbNode(activeSpaceId(), {
        title: nextTitle,
        kind: "page",
        parent_id: current.parent_id ?? current.folder_id ?? null,
        content_markdown: nextMd,
      });
      animateLayout(160);
      allNodes.update((list) => [created, ...list]);
      selectPageById(created.id, { notifyParent: true });
      pushToast({ title: chromeCopy().duplicate, severity: "success", timeout: 2200 });
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : editorCopy().createDocFailed,
        severity: "danger",
      });
    }
  };

  const handleExportCurrentMarkdown = async () => {
    const title = pageTitle().trim() || selectedPage()?.title || editorCopy().untitledDoc;
    const md = `# ${title}\n\n${getSessionMarkdown(editorSession)}`;
    try {
      await Clipboard.writeText(md);
      pushToast({ title: chromeCopy().exportMarkdown, severity: "success", timeout: 2200 });
    } catch {
      pushToast({ title: chromeCopy().copyLinkFailed, severity: "danger" });
    }
  };

  return (
    <View
      class="flex-1 flex-row bg-background overflow-hidden"
      testID={props.hideSidebar ? "page-editor-canvas" : "pages-view"}
    >
      {/* Left 272px Codync Roster (hidden when embedded in unified WorkspaceView) */}
      <If when={!props.hideSidebar}>
        <View class="w-[272px] bg-sidebar border-r border-border flex-col" testID="pages-sidebar">
          <View class="h-[54px] px-4 flex-row items-center justify-between gap-2">
            <Text class="text-base font-semibold text-foreground">{t("pages.title")}</Text>
            <View class="flex-row items-center gap-1.5">
              <Button
                testID="pages-search-toggle"
                accessibilityLabel={t("pages.search")}
                tooltip={<ToneTooltip label={t("pages.search")} />}
                style={MOTION.press}
                class={`h-8 w-8 rounded-full border border-border items-center justify-center active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring ${searchOpen() ? "bg-tint-strong" : "hover:bg-tint-field"}`}
                onPress={() => {
                  animateLayout(180);
                  const next = !searchOpen();
                  searchOpen.set(next);
                  if (!next) {
                    treeSearchRaw.set("");
                    treeSearchCommitted.set("");
                  }
                }}
              >
                <ToneIcon name="search" size={14} />
              </Button>
              <Button
                testID="pages-new-folder-btn"
                accessibilityLabel={t("pages.newFolder")}
                tooltip={<ToneTooltip label={t("pages.newFolder")} />}
                style={MOTION.press}
                class="h-8 w-8 rounded-full border border-border items-center justify-center hover:bg-tint-field active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring"
                onPress={() => openCreateFolderDialog()}
              >
                <ToneIcon name="folder" size={14} />
              </Button>
              <Button
                testID="pages-new-page-btn"
                accessibilityLabel={t("pages.newDoc")}
                tooltip={<ToneTooltip label={t("pages.newDoc")} shortcut="⌘N" />}
                disabled={creatingPage()}
                style={MOTION.press}
                class="h-8 w-8 rounded-full border border-border items-center justify-center hover:bg-tint-field active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring"
                onPress={() => void handleInstantCreatePage()}
              >
                <ToneIcon name="plus" size={14} />
              </Button>
            </View>
          </View>

          <If when={searchOpen()}>
            <View class="px-3 pb-2">
              <ToneInput
                value={treeSearchRaw()}
                placeholder={t("pages.filterPlaceholder")}
                autoFocus={true}
                testID="pages-tree-search"
                onChange={(v) => treeSearchRaw.set(v)}
                onCommittedChange={(v) => treeSearchCommitted.set(v)}
              />
            </View>
          </If>

          {/* Active folder context pill (only when a folder is selected, allows rename/delete) */}
          <If when={Boolean(selectedFolder())}>
            <View class="px-3 pb-1.5 flex-row items-center justify-between gap-1">
              <Text class="text-xs text-ink-tertiary truncate flex-1">
                {selectedFolder()?.title ?? ""}
              </Text>
              <ToneButton
                label={t("common.rename")}
                variant="ghost"
                size="sm"
                testID="pages-rename-folder-btn"
                onPress={() => {
                  const f = selectedFolder();
                  if (!f) return;
                  renameTarget.set(f);
                  renameName.set(f.title);
                  renameError.set(null);
                }}
              />
              <ToneButton
                label={t("common.delete")}
                variant="ghost"
                size="sm"
                testID="pages-delete-folder-btn"
                onPress={() => {
                  const f = selectedFolder();
                  if (f) handleDeleteNode(f);
                }}
              />
            </View>
          </If>

          <View class="flex-1 overflow-hidden">
            <If
              when={!loading() || allNodes().length > 0}
              else={
                <View class="px-3 py-2 gap-1.5">
                  <View style={G2} class="h-7 rounded-[8px] bg-tint-group" />
                  <View style={G2} class="h-7 rounded-[8px] bg-tint-group" />
                  <View style={G2} class="h-7 rounded-[8px] bg-tint-group" />
                </View>
              }
            >
              <Tree
                class="flex-1"
                listClass="px-2 pb-3 gap-0.5"
                itemClass="group rounded-[8px] bg-transparent hover:bg-tint-field selected:bg-tint-strong"
                itemStyle={G2}
                items={filteredTreeItems()}
                expanded={expandedIds()}
                selected={selectedPageId() ?? selectedFolderId()}
                reveal={true}
                accessibilityLabel={t("pages.treeA11y")}
                testID="pages-tree"
                renderItem={renderTreeRow}
                onExpandedChange={({ expanded }) => expandedIds.set(expanded)}
                onSelectedChange={({ selected }) => {
                  const target = allNodes().find((n) => n.id === selected);
                  if (!target) return;
                  if (target.kind === "folder") {
                    selectedFolderId.set(target.id);
                    expandedIds.update((ids) =>
                      ids.includes(selected)
                        ? ids.filter((id) => id !== selected)
                        : [...ids, selected],
                    );
                  } else if (target.kind === "page") {
                    selectPageById(selected, { notifyParent: true });
                  }
                }}
                onAction={({ id }) => selectPageById(id, { notifyParent: true })}
                empty={
                  <View class="px-4 py-6">
                    <Text class="text-xs text-ink-tertiary">{t("pages.emptyTree")}</Text>
                  </View>
                }
              />
            </If>
          </View>
        </View>
      </If>

      {/* Main Editor Canvas */}
      <View class="flex-1 flex-col bg-background overflow-hidden" testID="pages-editor-canvas">
        <If
          when={Boolean(selectedPage())}
          else={
            <View class="flex-1 items-center justify-center p-8">
              <ToneEmpty
                title={t("pages.emptyCanvas")}
                actionLabel={t("pages.newDoc")}
                onAction={() => void handleInstantCreatePage()}
              />
            </View>
          }
        >
          {/* Unified Notion Page Chrome: 45px minimal top bar + 200px Cover + Floating Icon + Centered Reading Column */}
          <WorkspacePageChrome
            breadcrumbs={chromeBreadcrumbs()}
            breadcrumbsTestID="pages-breadcrumbs"
            outlineBtnTestID="pages-outline-btn"
            deleteBtnTestID="pages-delete-btn"
            contentMaxWidthClass="max-w-[808px]"
            headerPaddingClass="px-8"
            icon={effectiveIcon()}
            coverUrl={effectiveCoverUrl()}
            coverPosition={effectiveCoverPosition()}
            isPinned={effectiveIsPinned()}
            saveStatus={saveStatus()}
            updatedAt={props.nodeMeta?.updatedAt ?? selectedPage()?.updated_at ?? null}
            shareUri={
              props.nodeMeta?.shareUri ??
              (selectedPage() ? `fdb://${activeSpaceId()}/page/${selectedPage()!.id}` : null)
            }
            onBreadcrumbPress={(id) => {
              if (props.onExternalBreadcrumbPress) {
                props.onExternalBreadcrumbPress(id);
                return;
              }
              selectedFolderId.set(id);
              if (!expandedIds().includes(id)) {
                expandedIds.update((ids) => [...ids, id]);
              }
            }}
            onChangeIcon={(icon) => updatePageChromeMeta({ icon })}
            onChangeCover={(coverUrl, coverPosition) =>
              updatePageChromeMeta({
                cover_url: coverUrl,
                ...(coverPosition !== undefined ? { cover_position: coverPosition } : {}),
              })
            }
            onTogglePin={() => updatePageChromeMeta({ is_pinned: !effectiveIsPinned() })}
            onOpenOutline={() => {
              animateLayout(180);
              outlineDrawerOpen.set(true);
            }}
            onDuplicate={() => void handleDuplicateCurrentPage()}
            onDelete={() => {
              if (props.onDeletePage) {
                props.onDeletePage();
                return;
              }
              const p = selectedPage();
              if (p) handleDeleteNode(p);
            }}
            extraMoreActions={[
              {
                id: "rename",
                label: editorCopy().renameDocBtn,
                testID: "pages-rename-doc-btn",
                onPress: () => {
                  const p = selectedPage();
                  if (!p) return;
                  renameTarget.set(p);
                  renameName.set(pageTitle() || p.title);
                  renameError.set(null);
                },
              },
              {
                id: "export-md",
                label: chromeCopy().exportMarkdown,
                testID: "pages-export-md-btn",
                onPress: () => void handleExportCurrentMarkdown(),
              },
            ]}
            headerSlot={
              <View class="pl-12 pr-2 pb-2">
                <Input
                  ref={(ref) => {
                    titleInputRef = ref;
                  }}
                  value={pageTitle()}
                  placeholder={t("pages.untitled")}
                  accessibilityLabel={t("pages.docTitleA11y")}
                  testID="pages-title-input"
                  style={{
                    fontSize: 32,
                    lineHeight: 40,
                    fontWeight: typographyPrefs().headingFontWeight,
                  }}
                  class="text-3xl font-bold text-foreground placeholder:text-ink-tertiary bg-transparent py-1"
                  onCompositionChange={({ composing }) => {
                    titleComposing = composing;
                    if (!composing) scheduleAutoSave();
                  }}
                  onChange={({ value }) => {
                    pageTitle.set(value);
                    if (!titleComposing) scheduleAutoSave();
                  }}
                  onSubmit={() => {
                    if (titleComposing) return;
                    editorRef?.focus();
                  }}
                />
              </View>
            }
          >
            {/* Centered 760px Reading Column (+ 48px left gutter for `+` / `⋮⋮` block handles) */}
            <View class="flex-1 px-8 pb-4 max-w-[808px] w-full self-center flex-col overflow-hidden">
              <View class="flex-1 relative overflow-hidden">
                <RichEditor
                  ref={(ref) => {
                    editorRef = ref;
                  }}
                  class="flex-1"
                  editor={editorSession}
                  editable={true}
                  pasteMaxSize={20 * 1024 * 1024}
                  placeholder={editorCopy().slashPlaceholderHint}
                  accessibilityLabel={t("pages.editorA11y")}
                  testID="pages-rich-editor"
                  bubbleMenuPlacement="top"
                  bubbleMenuOffset={8}
                  contentLayer={
                    <BlockSideHandles
                      visible={Boolean(selectedPage()) && !editorComposing()}
                      block={activeBlock()}
                      totalBlocks={totalBlocks()}
                      top={blockHandleTop()}
                      onAddBlockBelow={(blk) => handleBlockAddBelow(blk)}
                      onTurnInto={(blk, target: BlockTurnIntoTarget) =>
                        runBlockOperation(() => turnBlockInto(editorSession, blk, target))
                      }
                      onDuplicate={(blk) =>
                        runBlockOperation(() => duplicateBlock(editorSession, blk))
                      }
                      onMoveUp={(blk) =>
                        runBlockOperation(() => moveBlockUp(editorSession, blk))
                      }
                      onMoveDown={(blk) =>
                        runBlockOperation(() => moveBlockDown(editorSession, blk))
                      }
                      onDelete={(blk) =>
                        runBlockOperation(() => deleteBlock(editorSession, blk))
                      }
                    />
                  }
                  bubbleMenu={
                    <If when={bubbleMenuVisible()}>
                      <SelectionBubbleBar
                        format={selectionFormat()}
                        onToggleBold={() => runBubbleCommand(() => editorSession.run(toggleMark("bold")))}
                        onToggleItalic={() => runBubbleCommand(() => editorSession.run(toggleMark("italic")))}
                        onToggleStrike={() => runBubbleCommand(() => editorSession.run(toggleMark("strike")))}
                        onToggleCode={() => runBubbleCommand(() => editorSession.run(toggleMark("code")))}
                        onSetLink={(href) => runBubbleCommand(() => editorSession.run(setLink({ href })))}
                        onUnsetLink={() => runBubbleCommand(() => editorSession.run(unsetLink()))}
                        onTurnIntoH1={() =>
                          runBubbleCommand(() =>
                            editorSession.run(toggleNode("heading", "paragraph", { level: 1 })),
                          )
                        }
                        onTurnIntoH2={() =>
                          runBubbleCommand(() =>
                            editorSession.run(toggleNode("heading", "paragraph", { level: 2 })),
                          )
                        }
                        onTurnIntoParagraph={() =>
                          runBubbleCommand(() => editorSession.run(setNode("paragraph")))
                        }
                      />
                    </If>
                  }
                  classes={{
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
                      paragraph: "text-base text-foreground my-1",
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
                        "bg-surface px-3 py-2 text-xs font-medium text-ink-secondary border-r border-border",
                      tableCell: "px-3 py-2 text-sm text-foreground border-r border-border",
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
                  }}
                  styles={{
                    root: { fontWeight: typographyPrefs().uiFontWeight },
                    content: { fontWeight: typographyPrefs().uiFontWeight },
                    nodes: {
                      "heading[level=1]": { fontWeight: typographyPrefs().headingFontWeight },
                      "heading[level=2]": { fontWeight: typographyPrefs().headingFontWeight },
                      "heading[level=3]": { fontWeight: typographyPrefs().headingFontWeight },
                      codeBlock: {
                        fontSize: typographyPrefs().codeFontSize,
                        fontFamily: resolveMonoFontFamily(typographyPrefs().monoFamily),
                      },
                    },
                  }}
                  onMouseMove={(e) => {
                    try {
                      const pos = editorSession.posAtPageCoords(e.pagePosition);
                      if (typeof pos === "number") {
                        hoveredBlockPos.set(pos);
                        syncActiveBlockHandle(pos);
                      }
                    } catch {
                      // ignore before mount
                    }
                  }}
                  onScroll={({ offset, size }) => {
                    editorScrollY.set(offset.y);
                    if (size.height > 0) {
                      editorViewportHeight.set(size.height);
                    }
                  }}
                  onSelectionChange={({ selection }) => {
                    if (suppressSessionSync) return;
                    hoveredBlockPos.set(null);
                    syncSelectionFormat(selection);
                    syncActiveBlockHandle(null);
                    syncOverlaysFromSession();
                  }}
                  onPasteFiles={({ paste }) => {
                    void handlePasteFiles(paste);
                  }}
                  onCompositionChange={({ composing }) => {
                    editorComposing.set(composing);
                    if (!composing && !suppressSessionSync) {
                      refreshDocMirrors();
                      syncActiveBlockHandle();
                      syncOverlaysFromSession();
                      scheduleAutoSave();
                    }
                  }}
                  onChange={() => {
                    if (suppressSessionSync || editorComposing()) return;
                    refreshDocMirrors();
                    syncActiveBlockHandle();
                    syncOverlaysFromSession();
                    scheduleAutoSave();
                  }}
                />

                {/* `/` Slash Command Floating Menu */}
                <If when={slashActive()}>
                  <SlashMenu
                    commands={slashCommands()}
                    activeIndex={slashActiveIndex()}
                    query={slashQuery()}
                    position={slashPosition()}
                    onSelect={handleExecuteSlashCommand}
                    onDismiss={() => {
                      closeSlashMenu();
                      editorSession.run(exitSuggestion(SLASH_SUGGESTION_KEY));
                    }}
                  />
                </If>

                {/* `[[` WikiLink Autocomplete Floating Popup */}
                <If when={Boolean(wikiTrigger())}>
                  <WikiLinkPopup
                    candidates={wikiCandidates()}
                    activeIndex={wikiActiveIndex()}
                    query={wikiTrigger()?.query ?? ""}
                    position={wikiPosition()}
                    onSelect={handleSelectWikiCandidate}
                    onDismiss={() => {
                      const trigger = wikiTrigger();
                      if (trigger) {
                        wikiDismissedRangeKey = `${trigger.from}:${trigger.to}`;
                      }
                      closeWikiPopup();
                    }}
                  />
                </If>
              </View>
            </View>
          </WorkspacePageChrome>
        </If>
      </View>

      {/* Outline, Embeds & Backlinks Drawer */}
      <ToneSheet
        open={outlineDrawerOpen()}
        title={t("pages.outlineAndBacklinks")}
        subtitle={selectedPage()?.title ?? ""}
        widthClass="w-[360px]"
        onClose={() => outlineDrawerOpen.set(false)}
      >
        <View class="gap-2" testID="pages-outline-section">
          <Text class="text-xs font-medium text-ink-tertiary">{t("pages.outline")}</Text>
          <If
            when={headings().length > 0}
            else={<Text class="text-xs text-ink-tertiary">{t("pages.noHeadings")}</Text>}
          >
            <View class="gap-0.5">
              <Each of={headings()} key={(h) => h.id}>
                {(heading) => (
                  <Button
                    testID={`pages-outline-heading-${heading().index}`}
                    accessibilityLabel={formatEditorText(editorCopy().outlineJumpA11y, {
                      text: heading().text,
                    })}
                    style={{
                      ...MOTION.hover,
                      paddingLeft: 8 + (heading().level - 1) * 14,
                    }}
                    class="py-1.5 pr-2 rounded-[6px] items-start hover:bg-tint-field active:bg-tint-strong focus-visible:outline-2 focus-visible:outline-ring"
                    onPress={() => handleJumpToHeading(heading())}
                  >
                    <Text class="text-sm text-foreground truncate">{heading().text}</Text>
                  </Button>
                )}
              </Each>
            </View>
          </If>
        </View>

        <If when={fdbEmbeds().length > 0}>
          <View class="gap-2 pt-3 border-t border-border" testID="pages-embeds-section">
            <Text class="text-xs font-medium text-ink-tertiary">{editorCopy().embedsSection}</Text>
            <View class="gap-1.5">
              <Each of={fdbEmbeds()} key={(emb) => emb.uri}>
                {(emb) => (
                  <Button
                    testID={`pages-embed-${emb().uri}`}
                    accessibilityLabel={formatEditorText(editorCopy().openEmbedA11y, {
                      uri: emb().uri,
                    })}
                    style={MOTION.press}
                    class="rounded-[10px] bg-surface border border-border px-3 py-2 flex-row items-center justify-between gap-2 hover:bg-tint-field active:scale-[0.98]"
                    onPress={() => {
                      props.onOpenEmbedUri?.(emb().uri);
                      outlineDrawerOpen.set(false);
                    }}
                  >
                    <Text class="text-xs font-mono text-cobalt truncate flex-1">{emb().uri}</Text>
                    <If when={Boolean(emb().view)}>
                      <Text class="text-xs text-ink-tertiary">{emb().view ?? ""}</Text>
                    </If>
                  </Button>
                )}
              </Each>
            </View>
          </View>
        </If>

        <If when={wikiLinks().length > 0}>
          <View class="gap-2 pt-3 border-t border-border">
            <Text class="text-xs font-medium text-ink-tertiary">{t("pages.wikilinks")}</Text>
            <View class="flex-row flex-wrap gap-1.5">
              <Each of={wikiLinks()} key={(link) => link}>
                {(link) => (
                  <Button
                    testID={`pages-wikilink-${link()}`}
                    accessibilityLabel={t("pages.jumpToA11y", { target: link() })}
                    style={MOTION.press}
                    class="px-2.5 py-1 rounded-[8px] bg-tint-field hover:bg-tint-strong active:scale-[0.98]"
                    onPress={() => void handleOpenWikiLink(link())}
                  >
                    <Text class="text-xs font-medium text-cobalt">{`[[${link()}]]`}</Text>
                  </Button>
                )}
              </Each>
            </View>
          </View>
        </If>

        <View class="gap-2 pt-3 border-t border-border" testID="pages-backlinks-section">
          <Text class="text-xs font-medium text-ink-tertiary">{t("pages.backlinks")}</Text>
          <If
            when={backlinks().length > 0}
            else={<Text class="text-xs text-ink-tertiary">{t("pages.noBacklinks")}</Text>}
          >
            <View class="gap-1.5">
              <Each of={backlinks()} key={(b) => b.pageId}>
                {(link) => (
                  <Button
                    testID={`pages-backlink-${link().pageId}`}
                    accessibilityLabel={t("home.openDocA11y", { title: link().pageTitle })}
                    style={MOTION.press}
                    class="rounded-[12px] bg-surface p-3 gap-1 items-start hover:bg-tint-field active:scale-[0.98]"
                    onPress={() => {
                      selectPageById(link().pageId, { notifyParent: true });
                      outlineDrawerOpen.set(false);
                    }}
                  >
                    <Text class="text-sm font-medium text-foreground">{link().pageTitle}</Text>
                    <Text class="text-xs text-ink-secondary line-clamp-2">
                      {link().snippet}
                    </Text>
                  </Button>
                )}
              </Each>
            </View>
          </If>
        </View>
      </ToneSheet>

      {/* Create Folder Dialog (New Page is instant one-click) */}
      <ToneDialog
        open={createFolderDialogOpen()}
        title={t("pages.newFolder")}
        description={
          selectedFolder()
            ? t("pages.underFolder", { name: selectedFolder()?.title ?? "" })
            : undefined
        }
        testID="pages-create-dialog"
        onClose={() => createFolderDialogOpen.set(false)}
        footer={
          <View class="flex-row items-center gap-2">
            <ToneButton
              label={t("common.cancel")}
              variant="ghost"
              onPress={() => createFolderDialogOpen.set(false)}
            />
            <ToneButton
              label={t("common.create")}
              variant="primary"
              busy={creatingFolder()}
              testID="pages-confirm-create"
              onPress={() => void handleConfirmCreateFolder()}
            />
          </View>
        }
      >
        <ToneInput
          label={t("pages.nameLabel")}
          value={createFolderName()}
          placeholder={t("pages.folderNamePlaceholder")}
          error={createFolderError()}
          autoFocus={true}
          testID="pages-create-name-input"
          onChange={(v) => {
            createFolderName.set(v);
            if (createFolderError()) createFolderError.set(null);
          }}
          onSubmit={() => void handleConfirmCreateFolder()}
        />
      </ToneDialog>

      {/* Rename Folder / Page Dialog */}
      <ToneDialog
        open={Boolean(renameTarget())}
        title={
          renameTarget()?.kind === "folder" ? t("pages.renameFolder") : t("pages.renameDoc")
        }
        testID="pages-rename-dialog"
        onClose={() => renameTarget.set(null)}
        footer={
          <View class="flex-row items-center gap-2">
            <ToneButton
              label={t("common.cancel")}
              variant="ghost"
              onPress={() => renameTarget.set(null)}
            />
            <ToneButton
              label={t("common.save")}
              variant="primary"
              busy={renaming()}
              testID="pages-confirm-rename"
              onPress={() => void handleConfirmRename()}
            />
          </View>
        }
      >
        <ToneInput
          label={t("pages.nameLabel")}
          value={renameName()}
          error={renameError()}
          autoFocus={true}
          testID="pages-rename-input"
          onChange={(v) => {
            renameName.set(v);
            if (renameError()) renameError.set(null);
          }}
          onSubmit={() => void handleConfirmRename()}
        />
      </ToneDialog>
    </View>
  );
}

export function PagesView(): JSX.Element {
  return <PageEditorCanvas hideSidebar={false} />;
}

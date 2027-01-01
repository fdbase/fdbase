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
import { cleanup, computed, effect, type InputRef, type JSX, keymap, signal, View } from "nsh";
import {
  exitSuggestion,
  findNext,
  findPrev,
  Input,
  replaceAll,
  replaceNext,
  RichEditor,
  type RichEditorRef,
  type RichNodeJSON,
  setLink,
  setNode,
  setSearchState,
  toggleMark,
  toggleNode,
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
import {
  animateLayout,
  ToneEmpty,
} from "../ui";
import {
  type BlockTurnIntoTarget,
  type BreadcrumbSegment,
  buildNodeBreadcrumbs,
  deleteBlock,
  type DocHeadingPosition,
  duplicateBlock,
  EMPTY_SELECTION_FORMAT,
  extractFdbEmbeds,
  extractHeadingPositionsFromDoc,
  extractImageDirectives,
  extractLatexMathBlocks,
  extractMermaidBlocks,
  type FdbEmbedItem,
  getSessionMarkdown,
  jumpToHeadingPosition,
  type LatexMathBlockItem,
  type MarkdownImageDirective,
  type MermaidBlockItem,
  moveBlockDown,
  moveBlockUp,
  type ParsedFdbEmbedBlock,
  parseFdbEmbedBlocks,
  turnBlockInto,
} from "./workspace/editor/editorHelpers";
import { PagesFindBar } from "./pages/PagesFindBar";
import { PagesInlineCards } from "./pages/PagesInlineCards";
import { PagesNodeDialogs } from "./pages/PagesNodeDialogs";
import { PagesOutlineDrawer } from "./pages/PagesOutlineDrawer";
import { PagesSidebar } from "./pages/PagesSidebar";
import { createPageBlockHandles } from "./pages/pagesBlockHandles";
import { createPageChromeMeta } from "./pages/pagesChromeMeta";
import {
  createPageRichSession,
  SLASH_SUGGESTION_KEY,
} from "./pages/pagesEditorHelpers";
import {
  buildPageEditorClasses,
  buildPageEditorStyles,
} from "./pages/pagesEditorTheme";
import { hydratePageEmbeds } from "./pages/pagesEmbedHydration";
import { createPageOverlays } from "./pages/pagesOverlays";
import { createPageStarterAndActions } from "./pages/pagesStarterAndActions";
import { chromeCopy } from "./workspace/chrome/chromeI18n";
import {
  type ChromeBreadcrumb,
  type PageChromeMeta,
  WorkspacePageChrome,
} from "./workspace/chrome/WorkspacePageChrome";
import { BlockSideHandles } from "./workspace/editor/BlockSideHandles";
import { editorCopy } from "./workspace/editor/editorI18n";
import {
  type EmbedFileData,
  type EmbedTableData,
} from "./workspace/editor/EmbedNodeView";
import {
  EmptyPageStarter,
} from "./workspace/editor/EmptyPageStarter";
import {
  type ImageAlignment,
  ImageLightboxModal,
  type ImageWidthPreset,
} from "./workspace/editor/ImageLightboxModal";
import {
  PageVersionHistoryModal,
} from "./workspace/editor/PageVersionHistoryModal";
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
  /** Fires whenever icon, cover, cover position, pin state, or title_cache changes (W5). */
  onUpdateNodeMeta?: (patch: {
    title_cache?: string;
    icon?: string | null;
    cover_url?: string | null;
    cover_position?: number;
    is_pinned?: boolean;
  }) => void;
  /** W4: Optional callback to convert current empty page in-place to a database table. */
  onConvertToTable?: () => void | Promise<void>;
  /** W4: Backward-compatible alias passing the current pageId. */
  onConvertPageToTable?: (pageId: string) => void | Promise<void>;
  /** W4: Optional callback to upload a file from the empty page starter bar. */
  onUploadFile?: () => void | Promise<void>;
  /** Optional W12/W13 navigation history controls forwarded to WorkspacePageChrome. */
  canNavigateBack?: boolean;
  canNavigateForward?: boolean;
  onNavigateBack?: () => void;
  onNavigateForward?: () => void;
  onDuplicatePage?: () => void;
  onDeletePage?: () => void;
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

  // W17 Image Lightbox & W18 Find/Replace + Version History state
  const lightboxImage = signal<MarkdownImageDirective | null>(null);
  const versionHistoryOpen = signal<boolean>(false);
  const findBarOpen = signal<boolean>(false);
  const findQueryRaw = signal<string>("");
  const replaceQueryRaw = signal<string>("");
  const replaceRowOpen = signal<boolean>(false);

  // W25/W26 Live Embed caches (table & file data keyed by embed id)
  const embedTableCache = signal<Record<string, EmbedTableData>>({});
  const embedFileCache = signal<Record<string, EmbedFileData>>({});
  const embedAuthFailed = signal<Record<string, boolean>>({});

  // Scroll viewport tracking for floating menus & active outline heading (W18)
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
  const pendingDeleteTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const pagesOnly = computed<KbNode[]>(() =>
    allNodes().filter((n) => n.kind === "page"),
  );

  const selectedPage = computed<KbNode | null>(() => {
    const id = selectedPageId();
    if (!id) return null;
    return allNodes().find((n) => n.id === id && n.kind === "page") ?? null;
  });

  const {
    wikiKeyPlugin, slashActive, slashQuery, slashActiveIndex, slashPosition, slashCommands,
    wikiTrigger, wikiActiveIndex, wikiPosition, wikiCandidates, selectionFormat,
    selectedPlainText, selectedRange, bubbleMenuVisible, syncSelectionFormat, closeSlashMenu,
    openSlashAtRange, closeWikiPopup, dismissWikiPopup, handleExecuteSlashCommand,
    handleSelectWikiCandidate, syncOverlaysFromSession,
  } = createPageOverlays({
    getSession: () => editorSession,
    getAllNodes: () => allNodes(),
    getSelectedPageId: () => selectedPageId(),
    hasSelectedPage: () => Boolean(selectedPage()),
    isComposing: () => editorComposing(),
    isDisposed: () => disposed,
    isSessionSyncSuppressed: () => suppressSessionSync,
    getScrollY: () => editorScrollY(),
    getViewportHeight: () => editorViewportHeight(),
    refreshDocMirrors: () => refreshDocMirrors(),
    syncActiveBlockHandle: () => syncActiveBlockHandle(),
    scheduleAutoSave: () => scheduleAutoSave(),
    focusEditor: () => editorRef?.focus(),
  });

  const editorSession = createPageRichSession("", [wikiKeyPlugin]);

  const selectedFolder = computed<KbNode | null>(() => {
    const id = selectedFolderId();
    if (!id) return null;
    return allNodes().find((n) => n.id === id && n.kind === "folder") ?? null;
  });

  const breadcrumbs = computed<BreadcrumbSegment[]>(() =>
    buildNodeBreadcrumbs(allNodes(), selectedPage(), pageTitle()),
  );

  const {
    pageWidth,
    fontSize,
    effectiveIcon,
    effectiveCoverUrl,
    effectiveCoverPosition,
    effectiveIsPinned,
    loadLocalChromeMeta,
    handleChangePageWidth,
    handleChangeFontSize,
    updatePageChromeMeta,
  } = createPageChromeMeta({
    getNodeMeta: () => props.nodeMeta,
    getSelectedPageId: () => selectedPageId(),
    getOnUpdateNodeMeta: () => props.onUpdateNodeMeta,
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

  const parsedEmbedBlocks = computed<ParsedFdbEmbedBlock[]>(() =>
    parseFdbEmbedBlocks(markdownMirror()),
  );

  const mermaidBlocks = computed<MermaidBlockItem[]>(() =>
    extractMermaidBlocks(markdownMirror()),
  );

  const mathBlocks = computed<LatexMathBlockItem[]>(() =>
    extractLatexMathBlocks(markdownMirror()).filter((m) => m.display),
  );

  const imageDirectives = computed<MarkdownImageDirective[]>(() =>
    extractImageDirectives(markdownMirror()),
  );

  const isEmptyPage = computed<boolean>(
    () =>
      Boolean(selectedPage()) &&
      markdownMirror().trim().length === 0 &&
      !editorComposing(),
  );

  const activeHeadingIndex = computed<number>(() => {
    const list = headings();
    if (list.length === 0) return -1;
    const scrollTop = editorScrollY();
    let bestIdx = 0;
    for (let i = 0; i < list.length; i += 1) {
      const h = list[i];
      try {
        const coords = editorSession.coordsAtPos(Math.max(1, h.pos + 1)) as { y?: number } | null;
        if (coords && typeof coords.y === "number" && coords.y <= scrollTop + 72) {
          bestIdx = h.index;
        }
      } catch {
        // Fallback below if layout not measured yet
      }
    }
    return bestIdx;
  });

  // Hydrate live table & file data for W25/W26 `fdb-embed` cards
  hydratePageEmbeds({
    getBlocks: () => parsedEmbedBlocks(),
    tableCache: embedTableCache,
    fileCache: embedFileCache,
    authFailed: embedAuthFailed,
    isDisposed: () => disposed,
  });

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

  const {
    activeBlock,
    totalBlocks,
    blockHandleTop,
    hoveredBlockPos,
    draggingBlock,
    dropIndicatorTop,
    syncActiveBlockHandle,
    handleBlockAddBelow,
    runBlockOperation,
    handleDragStartBlock,
    handleDragMoveBlock,
    handleDragEndBlock,
  } = createPageBlockHandles({
    editorSession,
    isDisposed: () => disposed,
    refreshDocMirrors,
    syncSelectionFormat,
    scheduleAutoSave: () => scheduleAutoSave(),
    openSlashAtRange,
    focusEditor: () => editorRef?.focus(),
  });

  // W5: Real-time title sync to WorkspaceView tree, breadcrumbs & favorites
  const syncLiveTitleToWorkspace = (nextTitle: string) => {
    const clean = nextTitle.trim() || editorCopy().untitledDoc;
    const pid = selectedPageId();
    if (pid) {
      allNodes.update((list) =>
        list.map((n) => (n.id === pid ? { ...n, title: clean } : n)),
      );
    }
    props.onUpdateNodeMeta?.({ title_cache: clean });
  };

  // W18: In-page `⌘F` Find & Replace helpers
  const applyEditorSearchQuery = (q: string, rep: string) => {
    try {
      editorSession.run(setSearchState({ search: q, replace: rep, literal: true }));
    } catch {
      // ignore if session disposed
    }
  };

  const closeFindBar = () => {
    findBarOpen.set(false);
    findQueryRaw.set("");
    replaceQueryRaw.set("");
    replaceRowOpen.set(false);
    applyEditorSearchQuery("", "");
    editorRef?.focus();
  };

  const handleReplaceNext = () => {
    editorSession.run(replaceNext());
    refreshDocMirrors();
    scheduleAutoSave();
  };

  const handleReplaceAll = () => {
    editorSession.run(replaceAll());
    refreshDocMirrors();
    scheduleAutoSave();
  };

  const {
    handleStarterConvertToTable, handleStarterUploadFile, handleApplyStarterTemplate,
    handleApplyImageLightbox, handleRestorePageVersion, handleSelectionAskAi,
    handleAiReplaceSelection, handleAiInsertBelowSelection, handlePasteFiles,
    handleDuplicateCurrentPage, handleExportCurrentMarkdown,
  } = createPageStarterAndActions({
    editorSession,
    getSelectedPage: () => selectedPage(),
    getSelectedFolderId: () => selectedFolderId(),
    getPageTitle: () => pageTitle(),
    setPageTitle: (next) => pageTitle.set(next),
    getLightboxImage: () => lightboxImage(),
    setLightboxImage: (next) => lightboxImage.set(next),
    getSelectedRange: () => selectedRange(),
    appendNode: (created) => allNodes.update((list) => [created, ...list]),
    selectPageById: (pageId, selectOpts) => selectPageById(pageId, selectOpts),
    syncLiveTitleToWorkspace, refreshDocMirrors, syncActiveBlockHandle,
    scheduleAutoSave: () => scheduleAutoSave(),
    saveCurrentPageSilent: () => handleSaveCurrentPage(true),
    runBubbleCommand: (fn) => runBubbleCommand(fn),
    focusEditor: () => editorRef?.focus(),
    getOnConvertToTable: () => props.onConvertToTable,
    getOnConvertPageToTable: () => props.onConvertPageToTable,
    getOnUploadFile: () => props.onUploadFile,
    getOnOpenEmbedUri: () => props.onOpenEmbedUri,
    getOnDuplicatePage: () => props.onDuplicatePage,
  });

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
      syncLiveTitleToWorkspace(nextTitle);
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
    "mod+f",
    () => {
      if (!selectedPage()) return;
      findBarOpen.set(true);
    },
    { when: "always" },
  );
  keymap.bind(
    "escape",
    () => {
      if (findBarOpen()) {
        closeFindBar();
        return;
      }
      if (slashActive()) {
        closeSlashMenu();
        editorSession.run(exitSuggestion(SLASH_SUGGESTION_KEY));
        return;
      }
      if (wikiTrigger()) {
        dismissWikiPopup();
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
        syncLiveTitleToWorkspace(updated.title);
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

  const runBubbleCommand = (fn: () => void) => {
    fn();
    refreshDocMirrors();
    syncSelectionFormat();
    syncActiveBlockHandle();
    scheduleAutoSave();
    editorRef?.focus();
  };

  return (
    <View
      class="flex-1 flex-row bg-background overflow-hidden"
      testID={props.hideSidebar ? "page-editor-canvas" : "pages-view"}
    >
      {/* Left 272px Codync Roster (hidden when embedded in unified WorkspaceView) */}
      <If when={!props.hideSidebar}>
        <PagesSidebar
          searchOpen={searchOpen()}
          searchValue={treeSearchRaw()}
          selectedFolderTitle={selectedFolder() ? (selectedFolder()?.title ?? "") : null}
          creatingPage={creatingPage()}
          loading={loading()}
          hasNodes={allNodes().length > 0}
          treeItems={filteredTreeItems()}
          expandedIds={expandedIds()}
          selectedId={selectedPageId() ?? selectedFolderId()}
          onToggleSearch={() => {
            animateLayout(180);
            const next = !searchOpen();
            searchOpen.set(next);
            if (!next) {
              treeSearchRaw.set("");
              treeSearchCommitted.set("");
            }
          }}
          onSearchChange={(v) => treeSearchRaw.set(v)}
          onSearchCommit={(v) => treeSearchCommitted.set(v)}
          onNewFolder={() => openCreateFolderDialog()}
          onNewPage={() => void handleInstantCreatePage()}
          onRenameFolder={() => {
            const f = selectedFolder();
            if (!f) return;
            renameTarget.set(f);
            renameName.set(f.title);
            renameError.set(null);
          }}
          onDeleteFolder={() => {
            const f = selectedFolder();
            if (f) handleDeleteNode(f);
          }}
          onExpandedChange={(expanded) => expandedIds.set(expanded)}
          onSelectedChange={(selected) => {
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
          onAction={(id) => selectPageById(id, { notifyParent: true })}
        />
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
          {/* Unified Notion Page Chrome: 46px minimal top bar + 200px Cover + Floating Icon + Aligned Reading Column */}
          <WorkspacePageChrome
            breadcrumbs={chromeBreadcrumbs()}
            breadcrumbsTestID="pages-breadcrumbs"
            outlineBtnTestID="pages-outline-btn"
            deleteBtnTestID="pages-delete-btn"
            contentMaxWidthClass={pageWidth() === "wide" ? "max-w-none" : "max-w-[760px]"}
            headerPaddingClass="px-8"
            headerInsetClass="pl-12 pr-2"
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
            pageWidth={pageWidth()}
            onChangePageWidth={handleChangePageWidth}
            fontSize={fontSize()}
            onChangeFontSize={handleChangeFontSize}
            onOpenHistory={() => versionHistoryOpen.set(true)}
            canNavigateBack={props.canNavigateBack}
            canNavigateForward={props.canNavigateForward}
            onNavigateBack={props.onNavigateBack}
            onNavigateForward={props.onNavigateForward}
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
                id: "find-in-page",
                label: t("pages.search"),
                icon: "search",
                testID: "pages-find-btn",
                onPress: () => findBarOpen.set(true),
              },
              {
                id: "rename",
                label: editorCopy().renameDocBtn,
                icon: "pencil",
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
                icon: "copy",
                testID: "pages-export-md-btn",
                onPress: () => void handleExportCurrentMarkdown(),
              },
            ]}
            headerSlot={
              <View class="pl-12 pr-2 pb-2 flex-col gap-1">
                <Input
                  ref={(ref) => {
                    titleInputRef = ref;
                  }}
                  value={pageTitle()}
                  placeholder={t("pages.untitled")}
                  accessibilityLabel={t("pages.docTitleA11y")}
                  testID="pages-title-input"
                  style={{
                    fontSize: fontSize() === "large" ? 36 : fontSize() === "small" ? 28 : 32,
                    lineHeight: fontSize() === "large" ? 44 : fontSize() === "small" ? 36 : 40,
                    fontWeight: typographyPrefs().headingFontWeight,
                    letterSpacing: 0.2,
                  }}
                  class="text-3xl font-bold text-foreground placeholder:text-ink-tertiary bg-transparent py-1"
                  onCompositionChange={({ composing }) => {
                    titleComposing = composing;
                    if (!composing) {
                      syncLiveTitleToWorkspace(pageTitle());
                      scheduleAutoSave();
                    }
                  }}
                  onChange={({ value }) => {
                    pageTitle.set(value);
                    if (!titleComposing) {
                      syncLiveTitleToWorkspace(value);
                      scheduleAutoSave();
                    }
                  }}
                  onSubmit={() => {
                    if (titleComposing) return;
                    editorRef?.focus();
                  }}
                />
                <EmptyPageStarter
                  visible={isEmptyPage()}
                  onConvertToTable={() => void handleStarterConvertToTable()}
                  onUploadFile={() => void handleStarterUploadFile()}
                  onApplyTemplate={handleApplyStarterTemplate}
                />
              </View>
            }
          >
            {/* Reading Column (centered 760px or full-width) + 48px left gutter for block side handles */}
            <View
              class={`flex-1 px-8 pb-2 w-full self-center flex-col overflow-hidden ${
                pageWidth() === "wide" ? "max-w-none" : "max-w-[760px]"
              }`}
            >
              {/* W18: In-page Find & Replace Bar (`⌘F`) */}
              <If when={findBarOpen()}>
                <PagesFindBar
                  findQuery={findQueryRaw()}
                  replaceQuery={replaceQueryRaw()}
                  replaceRowOpen={replaceRowOpen()}
                  onFindQueryChange={(v) => findQueryRaw.set(v)}
                  onReplaceQueryChange={(v) => replaceQueryRaw.set(v)}
                  onApplyQuery={applyEditorSearchQuery}
                  onFindNext={() => editorSession.run(findNext())}
                  onFindPrev={() => editorSession.run(findPrev())}
                  onReplaceNext={handleReplaceNext}
                  onReplaceAll={handleReplaceAll}
                  onToggleReplaceRow={() => replaceRowOpen.update((v) => !v)}
                  onClose={closeFindBar}
                />
              </If>

              <View class="flex-1 min-h-[182px] relative overflow-hidden">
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
                      dragging={Boolean(draggingBlock())}
                      dropIndicatorTop={dropIndicatorTop()}
                      onDragStartBlock={handleDragStartBlock}
                      onDragMoveBlock={handleDragMoveBlock}
                      onDragEndBlock={handleDragEndBlock}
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
                        selectedText={selectedPlainText()}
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
                        onAskAi={handleSelectionAskAi}
                        onAiReplace={handleAiReplaceSelection}
                        onAiInsertBelow={handleAiInsertBelowSelection}
                      />
                    </If>
                  }
                  classes={buildPageEditorClasses(fontSize())}
                  styles={buildPageEditorStyles(fontSize(), typographyPrefs())}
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
                    onDismiss={dismissWikiPopup}
                  />
                </If>
              </View>

              {/* W16 / W17 / W25 / W26 Inline Live Cards Strip (Embeds, Mermaid, LaTeX, Images) */}
              <PagesInlineCards
                embedBlocks={parsedEmbedBlocks()}
                mermaidBlocks={mermaidBlocks()}
                mathBlocks={mathBlocks()}
                imageDirectives={imageDirectives()}
                embedTableCache={embedTableCache()}
                embedFileCache={embedFileCache()}
                embedAuthFailed={embedAuthFailed()}
                onOpenEmbedUri={props.onOpenEmbedUri}
                onOpenImage={(img) => lightboxImage.set(img)}
              />
            </View>
          </WorkspacePageChrome>
        </If>
      </View>

      {/* Outline, Embeds & Backlinks Drawer */}
      <PagesOutlineDrawer
        open={outlineDrawerOpen()}
        pageTitle={selectedPage()?.title ?? ""}
        headings={headings()}
        activeHeadingIndex={activeHeadingIndex()}
        fdbEmbeds={fdbEmbeds()}
        wikiLinks={wikiLinks()}
        backlinks={backlinks()}
        onClose={() => outlineDrawerOpen.set(false)}
        onJumpToHeading={handleJumpToHeading}
        onOpenEmbed={(uri) => {
          props.onOpenEmbedUri?.(uri);
          outlineDrawerOpen.set(false);
        }}
        onOpenWikiLink={(link) => void handleOpenWikiLink(link)}
        onSelectBacklink={(pageId) => {
          selectPageById(pageId, { notifyParent: true });
          outlineDrawerOpen.set(false);
        }}
      />

      {/* Create Folder Dialog (New Page is instant one-click) & Rename Folder / Page Dialog */}
      <PagesNodeDialogs
        createOpen={createFolderDialogOpen()}
        createName={createFolderName()}
        createError={createFolderError()}
        creating={creatingFolder()}
        parentFolderTitle={selectedFolder() ? (selectedFolder()?.title ?? "") : null}
        onCreateNameChange={(v) => {
          createFolderName.set(v);
          if (createFolderError()) createFolderError.set(null);
        }}
        onCreateConfirm={() => void handleConfirmCreateFolder()}
        onCreateClose={() => createFolderDialogOpen.set(false)}
        renameOpen={Boolean(renameTarget())}
        renameIsFolder={renameTarget()?.kind === "folder"}
        renameName={renameName()}
        renameError={renameError()}
        renaming={renaming()}
        onRenameNameChange={(v) => {
          renameName.set(v);
          if (renameError()) renameError.set(null);
        }}
        onRenameConfirm={() => void handleConfirmRename()}
        onRenameClose={() => renameTarget.set(null)}
      />
      {/* W17: Image Lightbox & Layout Modal */}
      <ImageLightboxModal
        open={Boolean(lightboxImage())}
        src={lightboxImage()?.url ?? ""}
        caption={lightboxImage()?.caption ?? ""}
        align={(lightboxImage()?.align ?? "center") as ImageAlignment}
        widthPercent={
          ((lightboxImage()?.widthPercent === 50 ||
            lightboxImage()?.widthPercent === 75 ||
            lightboxImage()?.widthPercent === 100
            ? lightboxImage()?.widthPercent
            : 100) as ImageWidthPreset)
        }
        onApply={handleApplyImageLightbox}
        onClose={() => lightboxImage.set(null)}
      />

      {/* W18: Document Version History & Diff Modal */}
      <PageVersionHistoryModal
        open={versionHistoryOpen()}
        spaceId={activeSpaceId()}
        pageId={selectedPage()?.id ?? ""}
        pageTitle={pageTitle() || selectedPage()?.title || ""}
        currentContent={markdownMirror()}
        onRestoreVersion={handleRestorePageVersion}
        onClose={() => versionHistoryOpen.set(false)}
      />
    </View>
  );
}

export function PagesView(): JSX.Element {
  return <PageEditorCanvas hideSidebar={false} />;
}

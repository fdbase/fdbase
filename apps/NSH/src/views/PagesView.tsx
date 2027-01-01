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
import { cleanup, Clipboard, computed, effect, type InputRef, type JSX, keymap, Scroll, signal, Storage, Text, View } from "nsh";
import {
  Button,
  CodeBlockHighlight,
  createRichEditor,
  exitSuggestion,
  findNext,
  findPrev,
  Input,
  insertContentAt,
  replaceAll,
  replaceNext,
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
  search,
  setLink,
  setNode,
  setSearchState,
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
import { FileDialog } from "nsh/desktop";
import { apiClient, getApiOrigin } from "../lib/api";
import { t } from "../lib/i18n";
import {
  activeRouteParams,
  activeSpace,
  activeSpaceId,
  authToken,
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
  extractImageDirectives,
  extractLatexMathBlocks,
  extractMermaidBlocks,
  type FdbEmbedItem,
  filterSlashCommands,
  filterWikiLinkCandidates,
  formatImageDirective,
  getSessionMarkdown,
  getStarterTemplateMarkdown,
  insertBlockBelowWithSlash,
  isImageMime,
  jumpToHeadingPosition,
  type LatexMathBlockItem,
  listTopLevelBlocks,
  type MarkdownImageDirective,
  type MermaidBlockItem,
  moveBlockDown,
  moveBlockUp,
  type ParsedFdbEmbedBlock,
  parseFdbEmbedBlocks,
  parseLocalFileUri,
  readSelectionFormatState,
  reorderBlockToIndex,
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
  type ChromeFontSize,
  type ChromePageWidth,
  type PageChromeMeta,
  WorkspacePageChrome,
} from "./workspace/chrome/WorkspacePageChrome";
import { BlockSideHandles } from "./workspace/editor/BlockSideHandles";
import { editorCopy, formatEditorText } from "./workspace/editor/editorI18n";
import {
  type EmbedFileData,
  EmbedNodeView,
  type EmbedTableData,
  type FdbEmbedSpec,
} from "./workspace/editor/EmbedNodeView";
import {
  EmptyPageStarter,
  type PageTemplateDef,
  type StarterTemplateId,
} from "./workspace/editor/EmptyPageStarter";
import {
  type ImageAlignment,
  ImageLightboxModal,
  type ImageLightboxValue,
  type ImageWidthPreset,
} from "./workspace/editor/ImageLightboxModal";
import {
  type PageVersionDetail,
  PageVersionHistoryModal,
} from "./workspace/editor/PageVersionHistoryModal";
import { type SelectionAiAction, SelectionBubbleBar } from "./workspace/editor/SelectionBubbleBar";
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

function formatEmbedCellValue(v: unknown): string | number | boolean | null | undefined {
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

  // Selection bubble bar format state & selected plain text (W27)
  const selectionFormat = signal<SelectionFormatState>(EMPTY_SELECTION_FORMAT);
  const selectedPlainText = signal<string>("");
  const selectedRange = signal<RichRange | null>(null);

  // Notion block side handles (plus & grip) tracking in `RichEditor.contentLayer` + W14 drag state
  const activeBlock = signal<TopLevelBlockInfo | null>(null);
  const totalBlocks = signal<number>(1);
  const blockHandleTop = signal<number>(4);
  const hoveredBlockPos = signal<number | null>(null);
  const draggingBlock = signal<TopLevelBlockInfo | null>(null);
  const dropIndicatorTop = signal<number | null>(null);
  const dropTargetIndex = signal<number | null>(null);

  // W13 reading layout & typography state
  const pageWidth = signal<ChromePageWidth>("narrow");
  const fontSize = signal<ChromeFontSize>("default");

  // W17 Image Lightbox & W18 Find/Replace + Version History state
  const lightboxImage = signal<MarkdownImageDirective | null>(null);
  const versionHistoryOpen = signal<boolean>(false);
  const findBarOpen = signal<boolean>(false);
  const findQueryRaw = signal<string>("");
  const replaceQueryRaw = signal<string>("");
  const replaceRowOpen = signal<boolean>(false);
  let findComposing = false;
  let replaceComposing = false;

  // W25/W26 Live Embed caches (table & file data keyed by embed id)
  const embedTableCache = signal<Record<string, EmbedTableData>>({});
  const embedFileCache = signal<Record<string, EmbedFileData>>({});
  const embedAuthFailed = signal<Record<string, boolean>>({});

  // Local fallback chrome state when `PagesView` runs standalone without external `nodeMeta`
  const localIcon = signal<string | null>(null);
  const localCoverUrl = signal<string | null>(null);
  const localCoverPosition = signal<number>(0.5);
  const localIsPinned = signal<boolean>(false);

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
      pageWidth.set("narrow");
      fontSize.set("default");
      return;
    }
    try {
      const raw = await Storage.getItem(pageChromeStorageKey(pageId));
      if (!raw) {
        localIcon.set(null);
        localCoverUrl.set(null);
        localCoverPosition.set(0.5);
        localIsPinned.set(false);
        pageWidth.set("narrow");
        fontSize.set("default");
        return;
      }
      const parsed = JSON.parse(raw) as {
        icon?: string | null;
        coverUrl?: string | null;
        coverPosition?: number;
        isPinned?: boolean;
        pageWidth?: ChromePageWidth;
        fontSize?: ChromeFontSize;
      };
      if (selectedPageId() !== pageId) return;
      localIcon.set(parsed.icon ?? null);
      localCoverUrl.set(parsed.coverUrl ?? null);
      localCoverPosition.set(typeof parsed.coverPosition === "number" ? parsed.coverPosition : 0.5);
      localIsPinned.set(Boolean(parsed.isPinned));
      pageWidth.set(parsed.pageWidth === "wide" ? "wide" : "narrow");
      fontSize.set(
        parsed.fontSize === "small" || parsed.fontSize === "large" ? parsed.fontSize : "default",
      );
    } catch {
      // ignore storage errors
    }
  };

  const persistLocalChromeMeta = (
    pageId: string,
    next: {
      icon: string | null;
      coverUrl: string | null;
      coverPosition: number;
      isPinned: boolean;
      pageWidth: ChromePageWidth;
      fontSize: ChromeFontSize;
    },
  ) => {
    void Storage.setItem(pageChromeStorageKey(pageId), JSON.stringify(next)).catch(() => undefined);
  };

  const handleChangePageWidth = (nextWidth: ChromePageWidth) => {
    pageWidth.set(nextWidth);
    const pid = selectedPageId();
    if (pid) {
      persistLocalChromeMeta(pid, {
        icon: effectiveIcon(),
        coverUrl: effectiveCoverUrl(),
        coverPosition: effectiveCoverPosition(),
        isPinned: effectiveIsPinned(),
        pageWidth: nextWidth,
        fontSize: fontSize(),
      });
    }
  };

  const handleChangeFontSize = (nextSize: ChromeFontSize) => {
    fontSize.set(nextSize);
    const pid = selectedPageId();
    if (pid) {
      persistLocalChromeMeta(pid, {
        icon: effectiveIcon(),
        coverUrl: effectiveCoverUrl(),
        coverPosition: effectiveCoverPosition(),
        isPinned: effectiveIsPinned(),
        pageWidth: pageWidth(),
        fontSize: nextSize,
      });
    }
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
        pageWidth: pageWidth(),
        fontSize: fontSize(),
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
  effect(() => {
    const blocks = parsedEmbedBlocks();
    const tableCache = embedTableCache();
    const fileCache = embedFileCache();
    for (const block of blocks) {
      if (!block.id) continue;
      if (block.kind === "table" && !tableCache[block.id]) {
        const tableId = block.id;
        void Promise.all([
          apiClient.getTable(tableId),
          apiClient.listTableRecords(tableId, { limit: 25 }),
        ])
          .then(([schema, recRes]) => {
            if (disposed) return;
            const boolKey = schema.fields.find((f) => f.type === "boolean")?.key;
            const titleKey = schema.fields[0]?.key ?? "title";
            const data: EmbedTableData = {
              title: schema.name,
              activeViewId: block.view ?? schema.views?.[0]?.id ?? "grid",
              views:
                schema.views && schema.views.length > 0
                  ? schema.views.map((v) => ({ id: v.id, name: v.name, type: v.viewMode }))
                  : [{ id: "grid", name: "Grid", type: "grid" }],
              columns: schema.fields
                .filter((f) => f.key !== titleKey)
                .slice(0, 3)
                .map((f) => ({
                  key: f.key,
                  name: f.name,
                  fieldType:
                    f.type === "number"
                      ? "number"
                      : f.type === "select"
                        ? "select"
                        : f.type === "boolean"
                          ? "checkbox"
                          : f.type === "date"
                            ? "date"
                            : "text",
                })),
              rows: recRes.records.map((rec) => {
                const cells = rec.cells ?? {};
                const rawTitle = cells[titleKey] ?? cells.title ?? cells.name ?? rec.id;
                return {
                  id: rec.id,
                  title: String(rawTitle ?? rec.id),
                  checked: boolKey ? Boolean(cells[boolKey]) : false,
                  cells: Object.fromEntries(
                    Object.entries(cells).map(([k, v]) => [k, formatEmbedCellValue(v)]),
                  ),
                };
              }),
            };
            embedTableCache.update((prev) => ({ ...prev, [tableId]: data }));
          })
          .catch((err) => {
            if (err && typeof err === "object" && "status" in err && (err as { status?: number }).status === 403) {
              embedAuthFailed.update((prev) => ({ ...prev, [`table:${tableId}`]: true }));
            }
          });
      } else if (block.kind === "file" && !fileCache[block.id]) {
        const fileId = block.id;
        void apiClient
          .getKbNode(fileId)
          .then((node) => {
            if (disposed) return;
            const excerpt = (node.content_markdown ?? "").trim().slice(0, 280);
            const data: EmbedFileData = {
              name: node.title,
              mimeType: node.mime_type ?? undefined,
              sizeBytes: node.size_bytes ?? undefined,
              previewUrl: apiClient.getKbDownloadUrl(node.id),
              previewText: excerpt || undefined,
              refinerySummary: excerpt || undefined,
              updatedAt: node.updated_at,
            };
            embedFileCache.update((prev) => ({ ...prev, [fileId]: data }));
          })
          .catch((err) => {
            if (err && typeof err === "object" && "status" in err && (err as { status?: number }).status === 403) {
              embedAuthFailed.update((prev) => ({ ...prev, [`file:${fileId}`]: true }));
            }
          });
      }
    }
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

  const syncSelectionFormat = (sel?: RichEditorSelection) => {
    try {
      selectionFormat.set(readSelectionFormatState(editorSession, sel));
      const rawSel = sel ?? (() => {
        const s = editorSession.selection;
        const anchor = typeof s.anchor === "number" ? s.anchor : 0;
        const head = typeof s.head === "number" ? s.head : anchor;
        return {
          from: Math.min(anchor, head),
          to: Math.max(anchor, head),
          empty: anchor === head,
        };
      })();
      if (!rawSel.empty && rawSel.to > rawSel.from) {
        selectedRange.set({ from: rawSel.from, to: rawSel.to });
        selectedPlainText.set(editorSession.textBetween(rawSel.from, rawSel.to, "\n"));
      } else {
        selectedRange.set(null);
        selectedPlainText.set("");
      }
    } catch {
      selectionFormat.set(EMPTY_SELECTION_FORMAT);
      selectedRange.set(null);
      selectedPlainText.set("");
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

  // W14: Real pointer-driven block drag-and-drop reorder
  const handleDragStartBlock = (blk: TopLevelBlockInfo, clientY: number) => {
    draggingBlock.set(blk);
    dropTargetIndex.set(blk.index);
    dropIndicatorTop.set(blockHandleTop());
    try {
      if (typeof editorSession.dragBlock === "function") {
        editorSession.dragBlock(blk.pos, { x: 80, y: clientY });
      }
    } catch {
      // Fallback to pointer index drop below
    }
  };

  const handleDragMoveBlock = (clientY: number) => {
    const dragging = draggingBlock();
    if (!dragging) return;
    try {
      if (typeof editorSession.dragTo === "function") {
        editorSession.dragTo({ x: 80, y: clientY });
      }
    } catch {
      // ignore before mount
    }
    try {
      const pos = editorSession.posAtPageCoords({ x: 120, y: clientY });
      if (typeof pos === "number") {
        const target = resolveActiveTopLevelBlock(editorSession, pos);
        if (target) {
          dropTargetIndex.set(target.index);
          const rect = editorSession.nodeRect(target.pos) as { y?: number; height?: number } | null;
          if (rect && typeof rect.y === "number") {
            const indicatorY =
              target.index > dragging.index && typeof rect.height === "number"
                ? rect.y + rect.height
                : rect.y;
            dropIndicatorTop.set(Math.max(0, Math.round(indicatorY)));
          }
        }
      }
    } catch {
      // ignore before mount
    }
  };

  const handleDragEndBlock = () => {
    const dragging = draggingBlock();
    const targetIdx = dropTargetIndex();
    const prevMd = getSessionMarkdown(editorSession);
    try {
      if (typeof editorSession.endDrag === "function") {
        editorSession.endDrag();
      }
    } catch {
      // ignore
    }
    const afterNativeMd = getSessionMarkdown(editorSession);
    if (dragging && targetIdx !== null && targetIdx !== dragging.index && afterNativeMd === prevMd) {
      reorderBlockToIndex(editorSession, dragging.index, targetIdx);
    }
    draggingBlock.set(null);
    dropTargetIndex.set(null);
    dropIndicatorTop.set(null);
    refreshDocMirrors();
    syncActiveBlockHandle(null);
    scheduleAutoSave();
  };

  // W4: EmptyPageStarter handlers
  const handleStarterConvertToTable = async () => {
    const current = selectedPage();
    if (!current) return;
    if (props.onConvertToTable) {
      await props.onConvertToTable();
      return;
    }
    if (props.onConvertPageToTable) {
      await props.onConvertPageToTable(current.id);
      return;
    }
    try {
      const created = await apiClient.createTable(activeSpaceId(), {
        name: pageTitle().trim() || current.title || editorCopy().untitledDoc,
      });
      pushToast({ title: created.name, severity: "success", timeout: 2200 });
      props.onOpenEmbedUri?.(`fdb://${activeSpaceId()}/table/${created.id}`);
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : t("common.createFailed"),
        severity: "danger",
      });
    }
  };

  const handleStarterUploadFile = async () => {
    if (props.onUploadFile) {
      await props.onUploadFile();
      return;
    }
    try {
      const picked = await FileDialog.openFile();
      if (!picked) return;
      const filename = picked.split("/").pop() ?? "file";
      const uploaded = await apiClient.uploadKbLocalFile(
        activeSpaceId(),
        picked,
        selectedFolderId(),
        { filename },
      );
      const url = apiClient.getKbDownloadUrl(uploaded.id);
      editorSession.setContent(buildPastedFileMarkdown(filename, url, uploaded.mime_type), "markdown");
      refreshDocMirrors();
      scheduleAutoSave();
      pushToast({
        title: formatEditorText(editorCopy().pasteUploaded, { name: filename }),
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : editorCopy().pasteFailed,
        severity: "danger",
      });
    }
  };

  const handleApplyStarterTemplate = (tpl: PageTemplateDef | StarterTemplateId) => {
    const isZh = editorCopy().untitledDoc === "未命名文档";
    const resolved =
      typeof tpl === "string"
        ? (() => {
            const generated = getStarterTemplateMarkdown(tpl, isZh);
            return { suggestedTitle: generated.title, markdown: generated.content };
          })()
        : { suggestedTitle: tpl.suggestedTitle, markdown: tpl.markdown };
    const currentTitle = pageTitle().trim();
    if (
      !currentTitle ||
      currentTitle === editorCopy().untitledDoc ||
      currentTitle === t("pages.untitled")
    ) {
      pageTitle.set(resolved.suggestedTitle);
      syncLiveTitleToWorkspace(resolved.suggestedTitle);
    }
    editorSession.setContent(resolved.markdown, "markdown");
    refreshDocMirrors();
    syncActiveBlockHandle(null);
    scheduleAutoSave();
    editorRef?.focus();
  };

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

  // W17: Apply image lightbox alignment / width / caption back to Markdown
  const handleApplyImageLightbox = (next: ImageLightboxValue) => {
    const target = lightboxImage();
    if (!target) return;
    const currentMd = getSessionMarkdown(editorSession);
    const replacement = formatImageDirective({
      url: next.url,
      caption: next.caption,
      widthPercent: next.widthPercent,
      align: next.align,
    });
    if (currentMd.includes(target.raw)) {
      editorSession.setContent(currentMd.replace(target.raw, replacement), "markdown");
      refreshDocMirrors();
      scheduleAutoSave();
    }
    lightboxImage.set(null);
  };

  // W18: Restore document version from PageVersionHistoryModal
  const handleRestorePageVersion = async (ver: PageVersionDetail) => {
    const current = selectedPage();
    if (!current) return;
    const origin = getApiOrigin();
    const token = authToken();
    try {
      await fetch(
        `${origin}/api/v1/spaces/${encodeURIComponent(activeSpaceId())}/kb/pages/${encodeURIComponent(current.id)}/versions/${encodeURIComponent(ver.id)}/restore`,
        {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({}),
        },
      );
    } catch {
      // Fall back to direct editor apply + save below
    }
    const nextTitle = ver.title?.trim() || pageTitle();
    pageTitle.set(nextTitle);
    syncLiveTitleToWorkspace(nextTitle);
    editorSession.setContent(ver.content_md, "markdown");
    refreshDocMirrors();
    await handleSaveCurrentPage(true);
    pushToast({
      title: `${editorCopy().versionHistoryRestore} (v${ver.version_num})`,
      severity: "success",
      timeout: 2400,
    });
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

  // W27: SelectionBubbleBar Ask AI streaming handler + Replace / Insert below
  const handleSelectionAskAi = async function* (
    action: SelectionAiAction,
    text: string,
  ): AsyncIterable<string> {
    const origin = getApiOrigin();
    const token = authToken();
    const instructionMap: Record<SelectionAiAction, string> = {
      polish: "请在不改变原意的前提下润色以下文字，使其更清晰自然，仅输出改写结果：",
      shorten: "请精简以下文字，保留核心信息，仅输出精简结果：",
      expand: "请补充细节并扩写以下文字，保持专业克制的表达，仅输出扩写结果：",
      translate: "请将以下文字在中英文之间自然互译，仅输出译文：",
      extract_tasks: "请从以下文字中提取可执行的 Markdown 待办清单（- [ ] ...），仅输出清单：",
    };
    try {
      const res = await fetch(`${origin}/api/v1/ai/editor-assist`, {
        method: "POST",
        headers: {
          Accept: "text/event-stream, application/json",
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          space_id: activeSpaceId(),
          action,
          prompt: `${instructionMap[action]}\n\n${text}`,
          text,
        }),
      });
      if (res.ok) {
        const contentType = res.headers.get("content-type") ?? "";
        if (contentType.includes("application/json")) {
          const data = (await res.json()) as { text?: string; content?: string; output?: string };
          const out = data.text ?? data.content ?? data.output ?? "";
          if (out) {
            yield out;
            return;
          }
        } else if (res.body) {
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            const chunk = decoder.decode(value, { stream: true });
            if (chunk) yield chunk;
          }
          return;
        }
      }
    } catch {
      // Fallback below when offline or gateway endpoint unavailable
    }

    // Graceful offline deterministic transformation fallback
    const cleaned = text.trim();
    if (action === "extract_tasks") {
      const lines = cleaned
        .split(/[。\n；;]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      yield lines.map((s) => `- [ ] ${s}`).join("\n");
    } else if (action === "shorten") {
      yield cleaned.length > 60 ? `${cleaned.slice(0, 56)}…` : cleaned;
    } else {
      yield cleaned;
    }
  };

  const handleAiReplaceSelection = (nextText: string) => {
    const range = selectedRange();
    if (!range) return;
    runBubbleCommand(() => {
      editorSession.run(insertContentAt(range, nextText));
    });
  };

  const handleAiInsertBelowSelection = (nextText: string) => {
    const range = selectedRange();
    const insertPos = range ? range.to : Math.max(1, editorSession.selection.anchor ?? 1);
    runBubbleCommand(() => {
      editorSession.run(
        insertContentAt(
          { from: insertPos, to: insertPos },
          [{ type: "paragraph", content: [{ type: "text", text: nextText }] }],
        ),
      );
    });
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
          <View class="h-[46px] px-4 border-b border-outline/40 flex-row items-center justify-between gap-2">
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
                <View
                  testID="pages-find-bar"
                  style={{ ...G2, ...MOTION.popover }}
                  class="mb-2 ml-12 mr-2 p-2 rounded-[10px] bg-popover border border-border shadow-tone-m flex-col gap-1.5"
                >
                  <View class="flex-row items-center gap-1.5">
                    <ToneIcon name="search" size={13} class="tint-ink-tertiary" />
                    <Input
                      value={findQueryRaw()}
                      placeholder={t("pages.filterPlaceholder")}
                      accessibilityLabel={t("pages.search")}
                      autoFocus={true}
                      testID="pages-find-input"
                      class="flex-1 h-7 px-2 rounded-[6px] bg-tint-field border border-input text-xs text-foreground placeholder:text-ink-tertiary"
                      onCompositionChange={({ composing }) => {
                        findComposing = composing;
                        if (!composing) applyEditorSearchQuery(findQueryRaw(), replaceQueryRaw());
                      }}
                      onChange={({ value }) => {
                        findQueryRaw.set(value);
                        if (!findComposing) applyEditorSearchQuery(value, replaceQueryRaw());
                      }}
                      onSubmit={() => {
                        if (findComposing) return;
                        editorSession.run(findNext());
                      }}
                    />
                    <Button
                      testID="pages-find-prev"
                      accessibilityLabel="Previous match"
                      style={MOTION.press}
                      class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field"
                      onPress={() => editorSession.run(findPrev())}
                    >
                      <ToneIcon name="chevron-up" size={14} class="tint-ink-secondary" />
                    </Button>
                    <Button
                      testID="pages-find-next"
                      accessibilityLabel="Next match"
                      style={MOTION.press}
                      class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field"
                      onPress={() => editorSession.run(findNext())}
                    >
                      <ToneIcon name="chevron-down" size={14} class="tint-ink-secondary" />
                    </Button>
                    <Button
                      testID="pages-find-toggle-replace"
                      accessibilityLabel={editorCopy().aiReplace}
                      selected={replaceRowOpen()}
                      style={MOTION.press}
                      class={`h-7 px-2 rounded-[6px] items-center justify-center ${
                        replaceRowOpen() ? "bg-tint-strong" : "hover:bg-tint-field"
                      }`}
                      onPress={() => replaceRowOpen.update((v) => !v)}
                    >
                      <Text class="text-xs text-ink-secondary">{editorCopy().aiReplace}</Text>
                    </Button>
                    <Button
                      testID="pages-find-close"
                      accessibilityLabel={t("common.close")}
                      style={MOTION.press}
                      class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field"
                      onPress={closeFindBar}
                    >
                      <ToneIcon name="x" size={14} class="tint-ink-secondary" />
                    </Button>
                  </View>

                  <If when={replaceRowOpen()}>
                    <View class="flex-row items-center gap-1.5 pl-5">
                      <Input
                        value={replaceQueryRaw()}
                        placeholder={editorCopy().aiReplace}
                        accessibilityLabel={editorCopy().aiReplace}
                        testID="pages-replace-input"
                        class="flex-1 h-7 px-2 rounded-[6px] bg-tint-field border border-input text-xs text-foreground placeholder:text-ink-tertiary"
                        onCompositionChange={({ composing }) => {
                          replaceComposing = composing;
                          if (!composing) applyEditorSearchQuery(findQueryRaw(), replaceQueryRaw());
                        }}
                        onChange={({ value }) => {
                          replaceQueryRaw.set(value);
                          if (!replaceComposing) applyEditorSearchQuery(findQueryRaw(), value);
                        }}
                        onSubmit={() => {
                          if (replaceComposing) return;
                          editorSession.run(replaceNext());
                          refreshDocMirrors();
                          scheduleAutoSave();
                        }}
                      />
                      <Button
                        testID="pages-replace-one"
                        style={MOTION.press}
                        class="h-7 px-2.5 rounded-[6px] bg-tint-field hover:bg-tint-strong items-center justify-center"
                        onPress={() => {
                          editorSession.run(replaceNext());
                          refreshDocMirrors();
                          scheduleAutoSave();
                        }}
                      >
                        <Text class="text-xs text-foreground">{editorCopy().aiReplace}</Text>
                      </Button>
                      <Button
                        testID="pages-replace-all"
                        style={MOTION.press}
                        class="h-7 px-2.5 rounded-[6px] bg-tint-field hover:bg-tint-strong items-center justify-center"
                        onPress={() => {
                          editorSession.run(replaceAll());
                          refreshDocMirrors();
                          scheduleAutoSave();
                        }}
                      >
                        <Text class="text-xs text-foreground">All</Text>
                      </Button>
                    </View>
                  </If>
                </View>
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
                      paragraph:
                        fontSize() === "large"
                          ? "text-lg text-foreground my-1.5"
                          : fontSize() === "small"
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
                    root: {
                      fontWeight: typographyPrefs().uiFontWeight,
                      fontSize: fontSize() === "large" ? 17 : fontSize() === "small" ? 14 : 15,
                      lineHeight: fontSize() === "large" ? 30 : fontSize() === "small" ? 24 : 26,
                      letterSpacing: fontSize() === "large" ? 0.25 : fontSize() === "small" ? 0.1 : 0.2,
                    },
                    content: {
                      fontWeight: typographyPrefs().uiFontWeight,
                      fontSize: fontSize() === "large" ? 17 : fontSize() === "small" ? 14 : 15,
                      lineHeight: fontSize() === "large" ? 30 : fontSize() === "small" ? 24 : 26,
                      letterSpacing: fontSize() === "large" ? 0.25 : fontSize() === "small" ? 0.1 : 0.2,
                    },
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

              {/* W16 / W17 / W25 / W26 Inline Live Cards Strip (Embeds, Mermaid, LaTeX, Images) */}
              <If
                when={
                  parsedEmbedBlocks().length > 0 ||
                  mermaidBlocks().length > 0 ||
                  mathBlocks().length > 0 ||
                  imageDirectives().length > 0
                }
              >
                <Scroll
                  testID="pages-inline-rich-cards"
                  class="pl-12 pr-2 pt-2 border-t border-border/60 shrink min-h-0 max-h-[420px]"
                  contentClass="flex-col gap-2 pb-4"
                >
                  <Each of={parsedEmbedBlocks()} key={(b) => `${b.index}-${b.kind}-${b.id}`}>
                    {(blk) => {
                      const spec = (): FdbEmbedSpec => ({
                        kind: blk().kind,
                        id: blk().id,
                        spaceId: blk().spaceId ?? activeSpaceId(),
                        uri: blk().uri,
                        view: blk().view,
                        filter: blk().filter,
                        title: blk().title,
                        pluginId: blk().pluginId,
                      });
                      const enabledPlugins = () => activeSpace()?.enabled_plugins;
                      const isPluginEnabled = () => {
                        const pid = blk().pluginId;
                        const list = enabledPlugins();
                        if (!pid || !list) return true;
                        return list.includes(pid);
                      };
                      const isUnauth = () =>
                        Boolean(embedAuthFailed()[`${blk().kind}:${blk().id}`]);
                      return (
                        <EmbedNodeView
                          spec={spec()}
                          pluginEnabled={isPluginEnabled()}
                          unauthorized={isUnauth()}
                          tableData={
                            blk().kind === "table" && blk().id
                              ? (embedTableCache()[blk().id] ?? null)
                              : null
                          }
                          fileData={
                            blk().kind === "file" && blk().id
                              ? (embedFileCache()[blk().id] ?? null)
                              : null
                          }
                          onOpenFull={(s) => {
                            const uri = s.uri ?? `fdb://${s.spaceId ?? activeSpaceId()}/${s.kind}/${s.id}`;
                            props.onOpenEmbedUri?.(uri);
                          }}
                          onToggleTableRow={(rowId, nextChecked) => {
                            const tid = blk().id;
                            if (!tid) return;
                            void apiClient
                              .updateTableRecord(tid, rowId, { cells: { done: nextChecked } })
                              .catch(() => {});
                          }}
                        />
                      );
                    }}
                  </Each>

                  <Each of={mermaidBlocks()} key={(m) => `mermaid-${m.index}`}>
                    {(dia) => (
                      <View
                        testID={`pages-mermaid-preview-${dia().index}`}
                        style={G2}
                        class="rounded-[10px] border border-border bg-surface p-3 flex-col gap-1.5"
                      >
                        <View class="flex-row items-center justify-between gap-2">
                          <View class="flex-row items-center gap-1.5">
                            <ToneIcon name="workflow" size={14} class="tint-ink-secondary" />
                            <Text class="text-xs font-medium text-foreground">
                              {`Mermaid · ${dia().diagramType}`}
                            </Text>
                          </View>
                          <Text class="text-xs text-ink-tertiary tabular-nums">
                            {`${dia().nodeCount} nodes · ${dia().edgeCount} edges`}
                          </Text>
                        </View>
                        <Text class="text-xs font-mono text-ink-secondary">{dia().source}</Text>
                      </View>
                    )}
                  </Each>

                  <Each of={mathBlocks()} key={(m) => `math-${m.index}`}>
                    {(eq) => (
                      <View
                        testID={`pages-math-preview-${eq().index}`}
                        style={G2}
                        class="rounded-[10px] border border-border bg-surface px-3 py-2 flex-row items-center gap-2"
                      >
                        <ToneIcon name="sigma" size={14} class="tint-ink-secondary" />
                        <Text class="text-xs font-mono text-foreground flex-1">
                          {eq().expression}
                        </Text>
                      </View>
                    )}
                  </Each>

                  <If when={imageDirectives().length > 0}>
                    <View class="flex-row flex-wrap items-center gap-1.5">
                      <Each of={imageDirectives()} key={(img, i) => `${i}-${img.url}`}>
                        {(img, idx) => (
                          <Button
                            testID={`pages-image-lightbox-trigger-${idx()}`}
                            accessibilityLabel={img().caption || editorCopy().imageLightboxTitle}
                            style={MOTION.press}
                            class="h-7 px-2.5 rounded-[7px] bg-tint-field hover:bg-tint-strong flex-row items-center gap-1.5"
                            onPress={() => lightboxImage.set(img())}
                          >
                            <ToneIcon name="image" size={13} class="tint-ink-secondary" />
                            <Text class="text-xs text-foreground truncate max-w-[180px]">
                              {img().caption || editorCopy().imageLightboxTitle}
                            </Text>
                          </Button>
                        )}
                      </Each>
                    </View>
                  </If>
                </Scroll>
              </If>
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
                {(heading) => {
                  const isActiveHeading = () => activeHeadingIndex() === heading().index;
                  return (
                    <Button
                      testID={`pages-outline-heading-${heading().index}`}
                      accessibilityLabel={formatEditorText(editorCopy().outlineJumpA11y, {
                        text: heading().text,
                      })}
                      selected={isActiveHeading()}
                      style={{
                        ...MOTION.hover,
                        paddingLeft: 8 + (heading().level - 1) * 14,
                      }}
                      class={`py-1.5 pr-2 rounded-[6px] items-start focus-visible:outline-2 focus-visible:outline-ring ${
                        isActiveHeading()
                          ? "bg-tint-strong"
                          : "hover:bg-tint-field active:bg-tint-strong"
                      }`}
                      onPress={() => handleJumpToHeading(heading())}
                    >
                      <Text
                        class={`text-sm truncate ${
                          isActiveHeading() ? "font-medium text-foreground" : "text-foreground"
                        }`}
                      >
                        {heading().text}
                      </Text>
                    </Button>
                  );
                }}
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

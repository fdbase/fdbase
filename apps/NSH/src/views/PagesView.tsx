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
import { cleanup, computed, type InputRef, type JSX, signal, View } from "nsh";
import { exitSuggestion, type RichEditorRef, type RichNodeJSON } from "nsh/base";
import { t } from "../lib/i18n";
import { activeSpaceId } from "../lib/store";
import type { KbNode } from "../lib/types";
import type { WorkspacePageTemplate } from "../lib/workspaceCreateApi";
import { animateLayout, ToneEmpty } from "../ui";
import {
  type BreadcrumbSegment,
  buildNodeBreadcrumbs,
  type DocHeadingPosition,
  getSessionMarkdown,
  jumpToHeadingPosition,
  type MarkdownImageDirective,
} from "./workspace/editor/editorHelpers";
import { PagesCanvasModals } from "./pages/PagesCanvasModals";
import { PagesEditorChrome } from "./pages/PagesEditorChrome";
import { PagesRichBody } from "./pages/PagesRichBody";
import { PagesSidebar } from "./pages/PagesSidebar";
import { createPageBlockHandles } from "./pages/pagesBlockHandles";
import { createPageChromeMeta } from "./pages/pagesChromeMeta";
import { createPageDocumentDerived } from "./pages/pagesDocumentDerived";
import { createPageRichSession, SLASH_SUGGESTION_KEY } from "./pages/pagesEditorHelpers";
import { hydratePageEmbeds } from "./pages/pagesEmbedHydration";
import { createPageFindAndKeymap } from "./pages/pagesKeymapAndFind";
import { createPageOverlays } from "./pages/pagesOverlays";
import { createPageStarterAndActions } from "./pages/pagesStarterAndActions";
import { createPageTreeCrud, type PageSaveStatus } from "./pages/pagesTreeCrud";
import type { ChromeBreadcrumb, PageChromeMeta } from "./workspace/chrome/WorkspacePageChrome";
import { editorCopy } from "./workspace/editor/editorI18n";
import type { EmbedFileData, EmbedTableData } from "./workspace/editor/EmbedNodeView";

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
  pageTemplates?: readonly WorkspacePageTemplate[];
  tablesEnabled?: boolean;
  filesEnabled?: boolean;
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
  const saveStatus = signal<PageSaveStatus>("saved");
  const editorComposing = signal<boolean>(false);
  const outlineDrawerOpen = signal<boolean>(false);
  const creatingPage = signal<boolean>(false);

  // W17 Image Lightbox & W18 Version History state
  const lightboxImage = signal<MarkdownImageDirective | null>(null);
  const versionHistoryOpen = signal<boolean>(false);

  // W25/W26 Live Embed caches (table & file data keyed by embed id)
  const embedTableCache = signal<Record<string, EmbedTableData>>({});
  const embedFileCache = signal<Record<string, EmbedFileData>>({});
  const embedAuthFailed = signal<Record<string, boolean>>({});

  // Scroll viewport tracking for floating menus & active outline heading (W18)
  const editorScrollY = signal<number>(0);
  const editorViewportHeight = signal<number>(480);

  // Create Folder & Rename dialogs
  const createFolderDialogOpen = signal<boolean>(false);
  const createFolderName = signal<string>("");
  const createFolderError = signal<string | null>(null);
  const creatingFolder = signal<boolean>(false);
  const renameTarget = signal<KbNode | null>(null);
  const renameName = signal<string>("");
  const renameError = signal<string | null>(null);
  const renaming = signal<boolean>(false);

  let titleInputRef: InputRef | null = null;
  let editorRef: RichEditorRef | null = null;
  let disposed = false;
  let suppressSessionSync = false;
  let titleComposing = false;

  const pagesOnly = computed<KbNode[]>(() => allNodes().filter((n) => n.kind === "page"));
  const selectedPage = computed<KbNode | null>(() => {
    const id = selectedPageId();
    return id ? (allNodes().find((n) => n.id === id && n.kind === "page") ?? null) : null;
  });

  const overlays = createPageOverlays({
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
    syncActiveBlockHandle: () => blockHandles.syncActiveBlockHandle(),
    scheduleAutoSave: () => crud.scheduleAutoSave(),
    focusEditor: () => editorRef?.focus(),
  });

  const editorSession = createPageRichSession("", [overlays.wikiKeyPlugin]);

  const selectedFolder = computed<KbNode | null>(() => {
    const id = selectedFolderId();
    return id ? (allNodes().find((n) => n.id === id && n.kind === "folder") ?? null) : null;
  });

  const breadcrumbs = computed<BreadcrumbSegment[]>(() =>
    buildNodeBreadcrumbs(allNodes(), selectedPage(), pageTitle()),
  );

  const chrome = createPageChromeMeta({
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
      icon: idx === segs.length - 1 ? chrome.effectiveIcon() : null,
    }));
  });

  const derived = createPageDocumentDerived({
    editorSession,
    getAllNodes: () => allNodes(),
    getPagesOnly: () => pagesOnly(),
    getSelectedPage: () => selectedPage(),
    getTreeSearchCommitted: () => treeSearchCommitted(),
    getMarkdownMirror: () => markdownMirror(),
    getDocSnapshot: () => docSnapshot(),
    isEditorComposing: () => editorComposing(),
    getEditorScrollY: () => editorScrollY(),
  });

  hydratePageEmbeds({
    getBlocks: () => derived.parsedEmbedBlocks(),
    tableCache: embedTableCache,
    fileCache: embedFileCache,
    authFailed: embedAuthFailed,
    isDisposed: () => disposed,
  });

  const refreshDocMirrors = () => {
    try {
      markdownMirror.set(getSessionMarkdown(editorSession));
      docSnapshot.set(editorSession.getJSON());
    } catch {
      // ignore if session already disposed
    }
  };

  const blockHandles = createPageBlockHandles({
    editorSession,
    isDisposed: () => disposed,
    refreshDocMirrors,
    syncSelectionFormat: overlays.syncSelectionFormat,
    scheduleAutoSave: () => crud.scheduleAutoSave(),
    openSlashAtRange: overlays.openSlashAtRange,
    focusEditor: () => editorRef?.focus(),
  });

  const syncLiveTitleToWorkspace = (nextTitle: string) => {
    const clean = nextTitle.trim() || editorCopy().untitledDoc;
    const pid = selectedPageId();
    if (pid) {
      allNodes.update((list) => list.map((n) => (n.id === pid ? { ...n, title: clean } : n)));
    }
    props.onUpdateNodeMeta?.({ title_cache: clean });
  };

  const actions = createPageStarterAndActions({
    editorSession,
    getSelectedPage: () => selectedPage(),
    getSelectedFolderId: () => selectedFolderId(),
    getPageTitle: () => pageTitle(),
    setPageTitle: (next) => pageTitle.set(next),
    getLightboxImage: () => lightboxImage(),
    setLightboxImage: (next) => lightboxImage.set(next),
    getSelectedRange: () => overlays.selectedRange(),
    appendNode: (created) => allNodes.update((list) => [created, ...list]),
    selectPageById: (pageId, selectOpts) => crud.selectPageById(pageId, selectOpts),
    syncLiveTitleToWorkspace,
    refreshDocMirrors,
    syncActiveBlockHandle: blockHandles.syncActiveBlockHandle,
    scheduleAutoSave: () => crud.scheduleAutoSave(),
    saveCurrentPageSilent: () => crud.handleSaveCurrentPage(true),
    runBubbleCommand: (fn) => runBubbleCommand(fn),
    focusEditor: () => editorRef?.focus(),
    getOnConvertToTable: () => props.onConvertToTable,
    getOnConvertPageToTable: () => props.onConvertPageToTable,
    getOnUploadFile: () => props.onUploadFile,
    getOnOpenEmbedUri: () => props.onOpenEmbedUri,
    getOnDuplicatePage: () => props.onDuplicatePage,
  });

  const stopTransactionListener = editorSession.on("transaction", () => {
    overlays.syncOverlaysFromSession();
  });

  cleanup(() => {
    disposed = true;
    stopTransactionListener();
    crud.clearTimers();
    overlays.wikiKeyPlugin.dispose();
    editorSession.dispose();
  });

  const crud = createPageTreeCrud({
    editorSession, allNodes, loading, selectedPageId, selectedFolderId, expandedIds,
    pageTitle, markdownMirror, docSnapshot, saveStatus, creatingPage, outlineDrawerOpen,
    selectionFormat: overlays.selectionFormat,
    hoveredBlockPos: blockHandles.hoveredBlockPos,
    createFolderDialogOpen, createFolderName, createFolderError, creatingFolder,
    renameTarget, renameName, renameError, renaming,
    getPagesOnly: () => pagesOnly(),
    getSelectedPage: () => selectedPage(),
    getTitleInputRef: () => titleInputRef,
    isDisposed: () => disposed,
    isEditorComposing: () => editorComposing(),
    isTitleComposing: () => titleComposing,
    setSuppressSessionSync: (suppressed) => { suppressSessionSync = suppressed; },
    closeSlashMenu: overlays.closeSlashMenu,
    closeWikiPopup: overlays.closeWikiPopup,
    syncActiveBlockHandle: blockHandles.syncActiveBlockHandle,
    loadLocalChromeMeta: chrome.loadLocalChromeMeta,
    syncLiveTitleToWorkspace,
    getPropPageId: () => props.pageId,
    getPropHideSidebar: () => props.hideSidebar,
    getOnSelectPageId: () => props.onSelectPageId,
  });

  const find = createPageFindAndKeymap({
    editorSession,
    hasSelectedPage: () => Boolean(selectedPage()),
    isSlashActive: () => overlays.slashActive(),
    hasWikiTrigger: () => Boolean(overlays.wikiTrigger()),
    isSearchOpen: () => searchOpen(),
    closeSidebarSearch: () => {
      searchOpen.set(false);
      treeSearchRaw.set("");
      treeSearchCommitted.set("");
    },
    closeSlashMenu: overlays.closeSlashMenu,
    dismissWikiPopup: overlays.dismissWikiPopup,
    refreshDocMirrors,
    scheduleAutoSave: crud.scheduleAutoSave,
    saveCurrentPage: () => crud.handleSaveCurrentPage(false),
    focusEditor: () => editorRef?.focus(),
  });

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
    overlays.syncSelectionFormat();
    blockHandles.syncActiveBlockHandle();
    crud.scheduleAutoSave();
    editorRef?.focus();
  };

  return (
    <View
      class="flex-1 flex-row bg-background overflow-hidden"
      testID={props.hideSidebar ? "page-editor-canvas" : "pages-view"}
    >
      <If when={!props.hideSidebar}>
        <PagesSidebar
          searchOpen={searchOpen()}
          searchValue={treeSearchRaw()}
          selectedFolderTitle={selectedFolder() ? (selectedFolder()?.title ?? "") : null}
          creatingPage={creatingPage()}
          loading={loading()}
          hasNodes={allNodes().length > 0}
          treeItems={derived.filteredTreeItems()}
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
          onNewFolder={() => {
            createFolderName.set("");
            createFolderError.set(null);
            createFolderDialogOpen.set(true);
          }}
          onNewPage={() => void crud.handleInstantCreatePage()}
          onRenameFolder={() => {
            const f = selectedFolder();
            if (!f) return;
            renameTarget.set(f);
            renameName.set(f.title);
            renameError.set(null);
          }}
          onDeleteFolder={() => {
            const f = selectedFolder();
            if (f) crud.handleDeleteNode(f);
          }}
          onExpandedChange={(expanded) => expandedIds.set(expanded)}
          onSelectedChange={(selected) => {
            const target = allNodes().find((n) => n.id === selected);
            if (!target) return;
            if (target.kind === "folder") {
              selectedFolderId.set(target.id);
              expandedIds.update((ids) =>
                ids.includes(selected) ? ids.filter((id) => id !== selected) : [...ids, selected],
              );
            } else if (target.kind === "page") {
              crud.selectPageById(selected, { notifyParent: true });
            }
          }}
          onAction={(id) => crud.selectPageById(id, { notifyParent: true })}
        />
      </If>

      <View class="flex-1 flex-col bg-background overflow-hidden" testID="pages-editor-canvas">
        <If
          when={Boolean(selectedPage())}
          else={
            <View class="flex-1 items-center justify-center p-8">
              <ToneEmpty
                title={t("pages.emptyCanvas")}
                actionLabel={t("pages.newDoc")}
                onAction={() => void crud.handleInstantCreatePage()}
              />
            </View>
          }
        >
          <PagesEditorChrome
            breadcrumbs={chromeBreadcrumbs()}
            chrome={chrome}
            derived={derived}
            find={find}
            actions={actions}
            saveStatus={saveStatus()}
            updatedAt={props.nodeMeta?.updatedAt ?? selectedPage()?.updated_at ?? null}
            shareUri={
              props.nodeMeta?.shareUri ??
              (selectedPage() ? `fdb://${activeSpaceId()}/page/${selectedPage()!.id}` : null)
            }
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
              if (!expandedIds().includes(id)) expandedIds.update((ids) => [...ids, id]);
            }}
            onOpenHistory={() => versionHistoryOpen.set(true)}
            onOpenOutline={() => {
              animateLayout(180);
              outlineDrawerOpen.set(true);
            }}
            onDelete={() => {
              if (props.onDeletePage) {
                props.onDeletePage();
                return;
              }
              const p = selectedPage();
              if (p) crud.handleDeleteNode(p);
            }}
            onOpenRenameDoc={() => {
              const p = selectedPage();
              if (!p) return;
              renameTarget.set(p);
              renameName.set(pageTitle() || p.title);
              renameError.set(null);
            }}
            title={pageTitle()}
            pageTemplates={props.pageTemplates}
            tablesEnabled={props.tablesEnabled}
            filesEnabled={props.filesEnabled}
            onTitleRef={(ref) => { titleInputRef = ref; }}
            onTitleCompositionChange={(composing) => {
              titleComposing = composing;
              if (!composing) {
                syncLiveTitleToWorkspace(pageTitle());
                crud.scheduleAutoSave();
              }
            }}
            onTitleChange={(value) => {
              pageTitle.set(value);
              if (!titleComposing) {
                syncLiveTitleToWorkspace(value);
                crud.scheduleAutoSave();
              }
            }}
            onTitleSubmit={() => {
              if (!titleComposing) editorRef?.focus();
            }}
            embedTableCache={embedTableCache()}
            embedFileCache={embedFileCache()}
            embedAuthFailed={embedAuthFailed()}
            onOpenEmbedUri={props.onOpenEmbedUri}
            onOpenImage={(img) => lightboxImage.set(img)}
          >
            <PagesRichBody
              editorSession={editorSession}
              fontSize={chrome.fontSize()}
              hasSelectedPage={Boolean(selectedPage())}
              editorComposing={editorComposing()}
              overlays={overlays}
              blockHandles={blockHandles}
              actions={actions}
              onEditorRef={(ref) => { editorRef = ref; }}
              onRunBubbleCommand={runBubbleCommand}
              onHoverBlockPos={(pos) => {
                blockHandles.hoveredBlockPos.set(pos);
                blockHandles.syncActiveBlockHandle(pos);
              }}
              onScrollViewport={(scrollY, viewportHeight) => {
                editorScrollY.set(scrollY);
                if (viewportHeight > 0) editorViewportHeight.set(viewportHeight);
              }}
              onSelectionChange={(selection) => {
                if (suppressSessionSync) return;
                blockHandles.hoveredBlockPos.set(null);
                overlays.syncSelectionFormat(selection);
                blockHandles.syncActiveBlockHandle(null);
                overlays.syncOverlaysFromSession();
              }}
              onPasteFiles={(paste) => { void actions.handlePasteFiles(paste); }}
              onCompositionChange={(composing) => {
                editorComposing.set(composing);
                if (!composing && !suppressSessionSync) {
                  refreshDocMirrors();
                  blockHandles.syncActiveBlockHandle();
                  overlays.syncOverlaysFromSession();
                  crud.scheduleAutoSave();
                }
              }}
              onContentChange={() => {
                if (suppressSessionSync || editorComposing()) return;
                refreshDocMirrors();
                blockHandles.syncActiveBlockHandle();
                overlays.syncOverlaysFromSession();
                crud.scheduleAutoSave();
              }}
              onDismissSlash={() => {
                overlays.closeSlashMenu();
                editorSession.run(exitSuggestion(SLASH_SUGGESTION_KEY));
              }}
            />
          </PagesEditorChrome>
        </If>
      </View>

      <PagesCanvasModals
        outlineOpen={outlineDrawerOpen()}
        pageId={selectedPage()?.id ?? ""}
        pageTitle={pageTitle() || selectedPage()?.title || ""}
        pageSubtitle={selectedPage()?.title ?? ""}
        markdownContent={markdownMirror()}
        derived={derived}
        onCloseOutline={() => outlineDrawerOpen.set(false)}
        onJumpToHeading={handleJumpToHeading}
        onOpenEmbed={(uri) => {
          props.onOpenEmbedUri?.(uri);
          outlineDrawerOpen.set(false);
        }}
        onOpenWikiLink={(link) => void crud.handleOpenWikiLink(link)}
        onSelectBacklink={(pageId) => {
          crud.selectPageById(pageId, { notifyParent: true });
          outlineDrawerOpen.set(false);
        }}
        createOpen={createFolderDialogOpen()}
        createName={createFolderName()}
        createError={createFolderError()}
        creating={creatingFolder()}
        parentFolderTitle={selectedFolder() ? (selectedFolder()?.title ?? "") : null}
        onCreateNameChange={(v) => {
          createFolderName.set(v);
          if (createFolderError()) createFolderError.set(null);
        }}
        onCreateConfirm={() => void crud.handleConfirmCreateFolder()}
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
        onRenameConfirm={() => void crud.handleConfirmRename()}
        onRenameClose={() => renameTarget.set(null)}
        lightboxImage={lightboxImage()}
        onApplyImageLightbox={actions.handleApplyImageLightbox}
        onCloseLightbox={() => lightboxImage.set(null)}
        versionHistoryOpen={versionHistoryOpen()}
        onRestorePageVersion={actions.handleRestorePageVersion}
        onCloseVersionHistory={() => versionHistoryOpen.set(false)}
      />
    </View>
  );
}

export function PagesView(): JSX.Element {
  return <PageEditorCanvas hideSidebar={false} />;
}

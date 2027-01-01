/**
 * KB tree loading, page selection, autosave/save, instant page creation, folder/page CRUD,
 * delete-with-Undo, WikiLink navigation, and space/route/controlled-pageId sync effects
 * extracted from `PageEditorCanvas`. Props are read lazily via getters (never snapshotted).
 */
import { effect, type InputRef } from "nsh";
import type { RichEditorSession, RichNodeJSON } from "nsh/base";
import { apiClient } from "../../lib/api";
import { t } from "../../lib/i18n";
import {
  activeRouteParams,
  activeSpaceId,
  dataRefreshTick,
  newItemRequest,
  pushToast,
  toastUndo,
} from "../../lib/store";
import type { KbNode } from "../../lib/types";
import { animateLayout } from "../../ui";
import {
  EMPTY_SELECTION_FORMAT,
  getSessionMarkdown,
  type SelectionFormatState,
} from "../workspace/editor/editorHelpers";
import { editorCopy } from "../workspace/editor/editorI18n";
import { flattenKbNodes } from "../workspace/workspaceData";

export type PageSaveStatus = "saved" | "dirty" | "saving";

export interface SignalHandle<T> {
  (): T;
  set: (v: T) => void;
  update: (fn: (prev: T) => T) => void;
}

export interface PageTreeCrudOptions {
  editorSession: RichEditorSession;
  allNodes: SignalHandle<KbNode[]>;
  loading: SignalHandle<boolean>;
  selectedPageId: SignalHandle<string | null>;
  selectedFolderId: SignalHandle<string | null>;
  expandedIds: SignalHandle<string[]>;
  pageTitle: SignalHandle<string>;
  markdownMirror: SignalHandle<string>;
  docSnapshot: SignalHandle<RichNodeJSON | null>;
  saveStatus: SignalHandle<PageSaveStatus>;
  creatingPage: SignalHandle<boolean>;
  outlineDrawerOpen: SignalHandle<boolean>;
  selectionFormat: SignalHandle<SelectionFormatState>;
  hoveredBlockPos: SignalHandle<number | null>;
  createFolderDialogOpen: SignalHandle<boolean>;
  createFolderName: SignalHandle<string>;
  createFolderError: SignalHandle<string | null>;
  creatingFolder: SignalHandle<boolean>;
  renameTarget: SignalHandle<KbNode | null>;
  renameName: SignalHandle<string>;
  renameError: SignalHandle<string | null>;
  renaming: SignalHandle<boolean>;
  getPagesOnly: () => KbNode[];
  getSelectedPage: () => KbNode | null;
  getTitleInputRef: () => InputRef | null;
  isDisposed: () => boolean;
  isEditorComposing: () => boolean;
  isTitleComposing: () => boolean;
  setSuppressSessionSync: (suppressed: boolean) => void;
  closeSlashMenu: () => void;
  closeWikiPopup: () => void;
  syncActiveBlockHandle: (preferredPos?: number | null) => void;
  loadLocalChromeMeta: (pageId: string | null) => Promise<void>;
  syncLiveTitleToWorkspace: (nextTitle: string) => void;
  getPropPageId: () => string | null | undefined;
  getPropHideSidebar: () => boolean | undefined;
  getOnSelectPageId: () => ((id: string) => void) | undefined;
}

export function createPageTreeCrud(opts: PageTreeCrudOptions) {
  let lastSavedTitle = "";
  let lastSavedMarkdown = "";
  let autoSaveTimer: ReturnType<typeof setTimeout> | null = null;
  const pendingDeleteTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const clearTimers = () => {
    if (autoSaveTimer) {
      clearTimeout(autoSaveTimer);
      autoSaveTimer = null;
    }
    for (const timer of pendingDeleteTimers.values()) clearTimeout(timer);
    pendingDeleteTimers.clear();
  };

  const loadPageIntoEditor = (page: KbNode | null) => {
    if (opts.isDisposed()) return;
    if (autoSaveTimer) {
      clearTimeout(autoSaveTimer);
      autoSaveTimer = null;
    }
    opts.closeSlashMenu();
    opts.closeWikiPopup();
    opts.setSuppressSessionSync(true);
    try {
      if (!page) {
        lastSavedTitle = "";
        lastSavedMarkdown = "";
        opts.pageTitle.set("");
        opts.markdownMirror.set("");
        opts.docSnapshot.set(null);
        opts.editorSession.setContent("", "markdown");
        opts.selectionFormat.set(EMPTY_SELECTION_FORMAT);
        opts.saveStatus.set("saved");
        return;
      }
      const md = page.content_markdown ?? "";
      lastSavedTitle = page.title;
      opts.pageTitle.set(page.title);
      opts.editorSession.setContent(md, "markdown");
      const normalized = getSessionMarkdown(opts.editorSession);
      lastSavedMarkdown = normalized;
      opts.markdownMirror.set(normalized);
      opts.docSnapshot.set(opts.editorSession.getJSON());
      opts.selectionFormat.set(EMPTY_SELECTION_FORMAT);
      opts.hoveredBlockPos.set(null);
      opts.syncActiveBlockHandle(null);
      void opts.loadLocalChromeMeta(page.id);
      opts.saveStatus.set("saved");
    } finally {
      setTimeout(() => {
        opts.setSuppressSessionSync(false);
      }, 0);
    }
  };

  const selectPageById = (pageId: string, selectOpts?: { notifyParent?: boolean }) => {
    if (opts.isDisposed()) return;
    const target = opts.allNodes().find((n) => n.id === pageId && n.kind === "page");
    if (!target) {
      // Controlled mode: page may exist on server before local tree cache includes it
      opts.selectedPageId.set(pageId);
      void apiClient
        .getKbNode(pageId)
        .then((detail) => {
          opts.allNodes.update((list) =>
            list.some((n) => n.id === detail.id)
              ? list.map((n) => (n.id === detail.id ? { ...n, ...detail } : n))
              : [detail, ...list],
          );
          if (opts.selectedPageId() === detail.id) {
            opts.selectedFolderId.set(detail.parent_id ?? detail.folder_id ?? null);
            loadPageIntoEditor(detail);
          }
        })
        .catch(() => {});
      return;
    }

    opts.selectedPageId.set(target.id);
    opts.selectedFolderId.set(target.parent_id ?? target.folder_id ?? null);
    loadPageIntoEditor(target);

    if (selectOpts?.notifyParent) {
      opts.getOnSelectPageId()?.(target.id);
    }

    if (target.content_markdown === undefined) {
      void apiClient
        .getKbNode(target.id)
        .then((detail) => {
          opts.allNodes.update((list) =>
            list.map((n) => (n.id === detail.id ? { ...n, ...detail } : n)),
          );
          if (opts.selectedPageId() === detail.id) {
            loadPageIntoEditor(detail);
          }
        })
        .catch(() => {});
    }
  };

  const loadSpaceTree = async (spaceId: string) => {
    opts.loading.set(true);
    let loaded: KbNode[] = [];
    try {
      const res = await apiClient.listKbTree(spaceId);
      loaded = flattenKbNodes(res.nodes ?? []);
    } catch {
      loaded = [];
    } finally {
      opts.loading.set(false);
    }
    opts.allNodes.set(loaded);

    const folderIds = loaded.filter((n) => n.kind === "folder").map((n) => n.id);
    opts.expandedIds.set(folderIds);

    // Controlled `props.pageId` takes precedence when provided
    const propPageId = opts.getPropPageId();
    if (propPageId !== undefined) {
      if (propPageId === null) {
        opts.selectedPageId.set(null);
        loadPageIntoEditor(null);
      } else {
        selectPageById(propPageId, { notifyParent: false });
      }
      return;
    }

    const routePageId = activeRouteParams().pageId;
    const currentId = opts.selectedPageId();
    const targetPage =
      (routePageId ? loaded.find((n) => n.id === routePageId && n.kind === "page") : null) ??
      (currentId ? loaded.find((n) => n.id === currentId && n.kind === "page") : null) ??
      loaded.find((n) => n.kind === "page") ??
      null;
    if (targetPage) {
      selectPageById(targetPage.id, { notifyParent: false });
    } else {
      opts.selectedPageId.set(null);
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
    const controlledId = opts.getPropPageId();
    if (controlledId === undefined) return;
    if (controlledId === null) {
      if (opts.selectedPageId() !== null) {
        opts.selectedPageId.set(null);
        loadPageIntoEditor(null);
      }
      return;
    }
    if (controlledId !== opts.selectedPageId()) {
      void Promise.resolve().then(() => selectPageById(controlledId, { notifyParent: false }));
    }
  });

  // Standalone route param sync
  effect(() => {
    if (opts.getPropPageId() !== undefined) return;
    const routePageId = activeRouteParams().pageId;
    if (routePageId && routePageId !== opts.selectedPageId()) {
      const match = opts.allNodes().find((n) => n.id === routePageId && n.kind === "page");
      if (match) {
        void Promise.resolve().then(() => selectPageById(match.id, { notifyParent: false }));
      }
    }
  });

  const handleSaveCurrentPage = async (silent = false) => {
    const current = opts.getSelectedPage();
    if (!current || opts.isEditorComposing() || opts.isTitleComposing()) return;
    if (autoSaveTimer) {
      clearTimeout(autoSaveTimer);
      autoSaveTimer = null;
    }
    const nextTitle = opts.pageTitle().trim() || current.title;
    const nextMd = getSessionMarkdown(opts.editorSession);
    opts.markdownMirror.set(nextMd);
    opts.docSnapshot.set(opts.editorSession.getJSON());
    opts.saveStatus.set("saving");

    try {
      const updated = await apiClient.saveKbPage(current.id, {
        title: nextTitle,
        content_markdown: nextMd,
      });
      opts.allNodes.update((list) =>
        list.map((n) => (n.id === current.id ? { ...n, ...updated } : n)),
      );
      lastSavedTitle = nextTitle;
      lastSavedMarkdown = nextMd;
      opts.syncLiveTitleToWorkspace(nextTitle);
      opts.saveStatus.set("saved");
    } catch (err) {
      opts.saveStatus.set("dirty");
      if (!silent) {
        pushToast({
          title: err instanceof Error ? err.message : t("common.saveFailed"),
          severity: "danger",
        });
      }
    }
  };

  const scheduleAutoSave = () => {
    const currentMd = getSessionMarkdown(opts.editorSession);
    if (
      opts.pageTitle().trim() === lastSavedTitle.trim() &&
      currentMd.trim() === lastSavedMarkdown.trim()
    ) {
      opts.saveStatus.set("saved");
      return;
    }
    opts.saveStatus.set("dirty");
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
    if (opts.creatingPage()) return;
    opts.creatingPage.set(true);
    const parentFolder = opts.selectedFolderId();
    const defaultTitle = editorCopy().untitledDoc;
    try {
      const created = await apiClient.createKbNode(activeSpaceId(), {
        title: defaultTitle,
        kind: "page",
        parent_id: parentFolder,
        content_markdown: "",
      });
      animateLayout(160);
      opts.allNodes.update((list) => [created, ...list]);
      if (parentFolder && !opts.expandedIds().includes(parentFolder)) {
        opts.expandedIds.update((ids) => [...ids, parentFolder]);
      }
      selectPageById(created.id, { notifyParent: true });
      setTimeout(() => {
        const input = opts.getTitleInputRef();
        input?.focus();
        input?.setSelection(0, created.title.length);
      }, 20);
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : editorCopy().createDocFailed,
        severity: "danger",
      });
    } finally {
      opts.creatingPage.set(false);
    }
  };

  let lastNewSeq = newItemRequest().seq;
  effect(() => {
    const req = newItemRequest();
    if (req.seq !== lastNewSeq) {
      lastNewSeq = req.seq;
      if (req.route === "pages" && !opts.getPropHideSidebar()) {
        void Promise.resolve().then(() => handleInstantCreatePage());
      }
    }
  });

  const handleDeleteNode = (target: KbNode) => {
    const snapshot = { ...target };
    const remaining = opts.allNodes().filter((n) => n.id !== snapshot.id);
    animateLayout(160);
    opts.allNodes.set(remaining);
    if (snapshot.kind === "folder") {
      if (opts.selectedFolderId() === snapshot.id) opts.selectedFolderId.set(null);
    } else if (opts.selectedPageId() === snapshot.id) {
      const nextPage = remaining.find((n) => n.kind === "page") ?? null;
      opts.selectedPageId.set(nextPage?.id ?? null);
      loadPageIntoEditor(nextPage);
      if (nextPage) {
        opts.getOnSelectPageId()?.(nextPage.id);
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
      opts.allNodes.update((list) =>
        list.some((n) => n.id === snapshot.id) ? list : [snapshot, ...list],
      );
      if (snapshot.kind === "page") {
        selectPageById(snapshot.id, { notifyParent: true });
      } else {
        opts.selectedFolderId.set(snapshot.id);
      }
    });
  };

  const handleOpenWikiLink = async (targetTitle: string) => {
    const existing = opts
      .getPagesOnly()
      .find((p) => p.title.trim().toLowerCase() === targetTitle.trim().toLowerCase());
    if (existing) {
      selectPageById(existing.id, { notifyParent: true });
      opts.outlineDrawerOpen.set(false);
      return;
    }
    try {
      const created = await apiClient.createKbNode(activeSpaceId(), {
        title: targetTitle,
        kind: "page",
        parent_id: opts.selectedFolderId(),
        content_markdown: "",
      });
      animateLayout(160);
      opts.allNodes.update((list) => [created, ...list]);
      selectPageById(created.id, { notifyParent: true });
      opts.outlineDrawerOpen.set(false);
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : t("pages.wikilinkCreateFailed"),
        severity: "danger",
      });
    }
  };

  const handleConfirmCreateFolder = async () => {
    const title = opts.createFolderName().trim();
    if (!title) {
      opts.createFolderError.set(t("pages.enterFolderName"));
      return;
    }
    opts.creatingFolder.set(true);
    opts.createFolderError.set(null);
    const parentFolder = opts.selectedFolderId();
    try {
      const created = await apiClient.createKbFolder(activeSpaceId(), title, parentFolder);
      animateLayout(160);
      opts.allNodes.update((list) => [created, ...list]);
      if (parentFolder && !opts.expandedIds().includes(parentFolder)) {
        opts.expandedIds.update((ids) => [...ids, parentFolder]);
      }
      opts.selectedFolderId.set(created.id);
      opts.expandedIds.update((ids) => [...ids, created.id]);
      opts.createFolderDialogOpen.set(false);
      opts.createFolderName.set("");
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("common.createFailed");
      opts.createFolderError.set(msg);
      pushToast({ title: msg, severity: "danger" });
    } finally {
      opts.creatingFolder.set(false);
    }
  };

  const handleConfirmRename = async () => {
    const target = opts.renameTarget();
    if (!target) return;
    const nextTitle = opts.renameName().trim();
    if (!nextTitle) {
      opts.renameError.set(t("pages.enterName"));
      return;
    }
    opts.renaming.set(true);
    opts.renameError.set(null);
    try {
      const updated =
        target.kind === "folder"
          ? await apiClient.updateKbFolder(target.id, { name: nextTitle })
          : await apiClient.saveKbPage(target.id, { title: nextTitle });
      animateLayout(160);
      opts.allNodes.update((list) =>
        list.map((n) => (n.id === target.id ? { ...n, ...updated } : n)),
      );
      if (opts.selectedPageId() === target.id) {
        opts.pageTitle.set(updated.title);
        lastSavedTitle = updated.title;
        opts.syncLiveTitleToWorkspace(updated.title);
      }
      opts.renameTarget.set(null);
    } catch (err) {
      opts.renameError.set(err instanceof Error ? err.message : t("common.renameFailed"));
    } finally {
      opts.renaming.set(false);
    }
  };

  return {
    clearTimers,
    loadPageIntoEditor,
    selectPageById,
    handleSaveCurrentPage,
    scheduleAutoSave,
    handleInstantCreatePage,
    handleDeleteNode,
    handleOpenWikiLink,
    handleConfirmCreateFolder,
    handleConfirmRename,
  };
}

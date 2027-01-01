/**
 * WorkspaceView — ADR-0005 Unified Knowledge Workspace Shell (`core.workspace`),
 * 1:1 aligned with Notion / Feishu left sidebar tree & native context menu.
 *
 * - Universal mixed nesting: every non-archived `page` / `table` / `folder` is expandable
 *   (with a faint disabled `No pages inside` placeholder when empty)
 * - Clean Notion-style header (title + search icon + `+` menu; filter capsules live inside on-demand search)
 * - Collapsible `Favorites` section via `Tree`'s `header` prop when `is_pinned === true` nodes exist
 * - Hover micro-actions (`group-hover:`): `+` instant subpage creation & `...` shared action menu
 * - Native `<ContextMenu closeOnPressOutside={false}>` with favorites, sub-create, copy link,
 *   duplicate (`⌘D`), rename (`⌘⇧R`), move (`⌘⇧P`), sibling reorder, trash + Undo, and footer meta
 * - Optimistic `handleUpdateNodeMeta` + `selectedNodeBreadcrumbs` bridge reserved for right-side canvases
 */
import {
  cleanup,
  Clipboard,
  computed,
  effect,
  type JSX,
  keymap,
  signal,
  Storage,
  Text,
  View,
} from "nsh";
import {
  Button,
  Popover,
  ResizablePanel,
  ResizablePanelGroup,
  type ResizeHandleContext,
  Tree,
  type TreeEntry,
  type TreeItem,
} from "nsh/base";
import { FileDialog } from "nsh/desktop";
import { ApiError, apiClient } from "../lib/api";
import { resolvedLocale, t } from "../lib/i18n";
import { registerWorkspaceShortcuts } from "../lib/shortcuts";
import {
  activeRouteParams,
  activeSpace,
  activeSpaceId,
  dataRefreshTick,
  navigate,
  newItemRequest,
  openDeepLink,
  pushToast,
  toastUndo,
} from "../lib/store";
import type {
  PluginItem,
  ReorderWorkspaceNodeItem,
  UpdateWorkspaceNodePayload,
  WorkspaceFilterKind,
  WorkspaceNode,
} from "../lib/types";
import {
  animateLayout,
  G2,
  MOTION,
  resolveMotionStyle,
  ToneEmpty,
  ToneIcon,
  type ToneIconName,
  ToneInput,
  ToneTooltip,
} from "../ui";
import { FilesView } from "./FilesView";
import { PageEditorCanvas } from "./PagesView";
import { TableCanvas } from "./TablesView";
import { CreateNodeMenu, type CreateNodeMenuOption } from "./workspace/CreateNodeMenu";
import { MoveNodeDialog } from "./workspace/MoveNodeDialog";
import type { PageChromeMeta } from "./workspace/chrome/WorkspacePageChrome";
import {
  WorkspaceContextMenu,
  WorkspaceNodeIcon,
  WorkspaceNodeMenuContent,
} from "./workspace/WorkspaceContextMenu";
import { WorkspaceMemoryPreview } from "./workspace/WorkspaceMemoryPreview";
import { WorkspaceNodeDialogs } from "./workspace/WorkspaceNodeDialogs";
import { type TrashNodeItem, WorkspaceTrashDrawer } from "./workspace/WorkspaceTrashDrawer";
import {
  buildReorderItemsAfterDrop,
  buildWorkspaceBreadcrumbs,
  buildWorkspaceTreeItems,
  canDropWorkspaceNode,
  canGoBackNav,
  canGoForwardNav,
  computeSiblingReorderItems,
  createNavHistory,
  createPendingDeleteQueue,
  extractTargetIdFromNode,
  filterWorkspaceNodes,
  getCurrentNavNodeId,
  getSiblingMoveState,
  getTableStarterPresets,
  goBackNavHistory,
  goForwardNavHistory,
  isDescendantOrSelf,
  isFolderLikeWorkspaceNode,
  isVirtualMemoryFileNode,
  isVirtualMemoryNode,
  isWorkspaceEmptyPlaceholderId,
  listWorkspaceTrashNodes,
  parseTargetUri,
  partitionWorkspaceTrash,
  permanentDeleteWorkspaceTrashNode,
  pruneNavHistory,
  pushNavHistory,
  registerOrResolveWorkspaceNode,
  restoreWorkspaceTrashNode,
  synthesizeWorkspaceNodesFromFallback,
  type TableStarterPreset,
  type TreeDropPosition,
  WORKSPACE_EMPTY_CHILD_PREFIX,
  type WorkspaceBreadcrumbItem,
  type WorkspaceNavHistoryState,
} from "./workspace/workspaceData";

/** ZC-17 native ResizablePanelGroup layout constraints & explicit/drag transition constants. */
export const WORKSPACE_SIDEBAR_DEFAULT_WIDTH = 272;
export const WORKSPACE_SIDEBAR_MIN_WIDTH = 200;
export const WORKSPACE_SIDEBAR_DRAG_MIN_WIDTH = 120;
export const WORKSPACE_SIDEBAR_SNAP_COLLAPSE_THRESHOLD = 148;
export const WORKSPACE_SIDEBAR_MAX_WIDTH = 440;
export const WORKSPACE_MAIN_MIN_WIDTH = 360;
export const WORKSPACE_SIDEBAR_EXPLICIT_TRANSITION_MS = 180;

export interface WorkspacePaneLayoutState {
  sidebarWidth: number;
  lastExpandedWidth: number;
  sidebarCollapsed: boolean;
  lastSelectedNodeId?: string | null;
}

/** Per-space persistence key for Workspace split-pane width, collapse state & active node (ZC-17). */
export function workspaceLayoutStorageKey(spaceId: string): string {
  return `fdbase.workspace.layout.v1:space:${(spaceId || "default").trim() || "default"}`;
}

/** Clamps an expanded workspace sidebar width into its valid ergonomic range `[200, 440]`. */
export function clampWorkspaceSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return WORKSPACE_SIDEBAR_DEFAULT_WIDTH;
  return Math.round(
    Math.min(WORKSPACE_SIDEBAR_MAX_WIDTH, Math.max(WORKSPACE_SIDEBAR_MIN_WIDTH, width)),
  );
}

/**
 * Pure magnetic snap-collapse resolver for native `<ResizablePanel onResize>` (ZC-17).
 * Dragging narrower than `WORKSPACE_SIDEBAR_SNAP_COLLAPSE_THRESHOLD` (148px) collapses
 * the sidebar while preserving `lastExpandedWidth` so explicit re-open restores it cleanly.
 */
export function resolveWorkspaceSidebarResize(
  reportedSize: number,
  currentLastExpanded: number,
): { collapsed: boolean; width: number; lastExpandedWidth: number } {
  const safeLast = clampWorkspaceSidebarWidth(currentLastExpanded);
  if (!Number.isFinite(reportedSize)) {
    return { collapsed: false, width: safeLast, lastExpandedWidth: safeLast };
  }
  if (reportedSize < WORKSPACE_SIDEBAR_SNAP_COLLAPSE_THRESHOLD) {
    return { collapsed: true, width: safeLast, lastExpandedWidth: safeLast };
  }
  const nextExpanded = clampWorkspaceSidebarWidth(reportedSize);
  return { collapsed: false, width: nextExpanded, lastExpandedWidth: nextExpanded };
}

/**
 * Reserved metadata sync contract for right-side Notion chrome (`PageEditorCanvas` / `TableCanvas`).
 * Ready for `verifier-notion` integration once Page/Table canvas components expose these props.
 */
export interface WorkspaceCanvasMetaBridge {
  workspaceNode: WorkspaceNode | null;
  breadcrumbs: WorkspaceBreadcrumbItem[];
  onUpdateNodeMeta: (nodeId: string, patch: UpdateWorkspaceNodePayload) => Promise<void>;
  onSelectBreadcrumb: (nodeId: string) => void;
  onCopyLink: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
}

async function copyTextToClipboard(text: string): Promise<void> {
  if (typeof Clipboard.writeText === "function") {
    await Clipboard.writeText(text);
    return;
  }
  if (typeof Clipboard.write === "function") {
    await Clipboard.write({ text });
  }
}

export function WorkspaceView(): JSX.Element {
  const nodes = signal<WorkspaceNode[]>([]);
  const loading = signal<boolean>(true);
  const usingFallback = signal<boolean>(false);
  const spacePlugins = signal<PluginItem[]>([]);

  const kindFilter = signal<WorkspaceFilterKind>("all");
  const selectedNodeId = signal<string | null>(null);
  const expandedIds = signal<string[]>([]);
  const favoritesExpanded = signal<boolean>(true);

  // ZC-17: Native ResizablePanelGroup split-pane state (drag 0ms vs explicit toggle 180ms)
  const sidebarSeedWidth = signal<number>(WORKSPACE_SIDEBAR_DEFAULT_WIDTH);
  const lastExpandedSidebarWidth = signal<number>(WORKSPACE_SIDEBAR_DEFAULT_WIDTH);
  const sidebarCollapsed = signal<boolean>(false);
  const persistedLastNodeId = signal<string | null>(null);
  let layoutPersistTimer: ReturnType<typeof setTimeout> | null = null;
  let loadedLayoutSpaceId: string | null = null;

  // Active right-click context menu key (`"tree:<nodeId>"` or `"fav:<nodeId>"`)
  const openContextMenuKey = signal<string | null>(null);
  // Independent hover `...` action Popover (W1) & hover `+` create-node Popover (W4)
  const openMorePopoverNodeId = signal<string | null>(null);
  const openRowCreatePopoverNodeId = signal<string | null>(null);

  // Optional parent node override when creating child Table / uploading child File from menu
  const pendingCreateParentId = signal<string | null | undefined>(undefined);

  // Search toggle & independent controlled signals (#7538)
  const searchOpen = signal<boolean>(false);
  const searchRaw = signal<string>("");
  const searchCommitted = signal<string>("");

  // Aggregated `+ New` menu popover (solely driven by Popover.onOpenChange — W1)
  const createMenuOpen = signal<boolean>(false);

  // W11: Mouse drag-and-drop tree reorder / nesting state
  const draggingNodeId = signal<string | null>(null);
  const dropTarget = signal<{ targetId: string; position: TreeDropPosition } | null>(null);
  let dragCandidateId: string | null = null;
  let dragOriginY = 0;

  // W12: Workspace navigation history (`⌘[` / `⌘]`) & Trash drawer state
  const navHistory = signal<WorkspaceNavHistoryState>(createNavHistory());
  const trashOpen = signal<boolean>(false);
  const trashItems = signal<TrashNodeItem[]>([]);
  const trashLoading = signal<boolean>(false);
  const trashBusyNodeId = signal<string | null>(null);
  const trashError = signal<string | null>(null);

  // Create Table dialog
  const createTableOpen = signal<boolean>(false);
  const createTableName = signal<string>("");
  const createTablePreset = signal<TableStarterPreset["key"]>("tasks");
  const createTableError = signal<string | null>(null);
  const creatingTable = signal<boolean>(false);

  // Fallback path upload dialog (when FileDialog is unavailable in headless env)
  const uploadDialogOpen = signal<boolean>(false);
  const uploadFilePath = signal<string>("");
  const uploadFileError = signal<string | null>(null);
  const uploadingFile = signal<boolean>(false);

  // Rename Node dialog (`⌘⇧R`)
  const renameTarget = signal<WorkspaceNode | null>(null);
  const renameValue = signal<string>("");
  const renameError = signal<string | null>(null);
  const renamingNode = signal<boolean>(false);

  // Move Node dialog (`⌘⇧P`)
  const moveTarget = signal<WorkspaceNode | null>(null);
  const movingNode = signal<boolean>(false);

  const pendingDeletes = createPendingDeleteQueue();
  const metaPatchSeq = new Map<string, number>();
  let isUnmounted = false;

  const isEn = () => resolvedLocale() === "en";

  const isPluginEnabled = (pluginId: string): boolean => {
    const live = spacePlugins().find(
      (p) => p.id === pluginId || `core.${p.module_id ?? ""}` === pluginId,
    );
    if (live !== undefined) return live.enabled;
    const spaceEnabled = activeSpace()?.enabled_plugins;
    if (Array.isArray(spaceEnabled) && spaceEnabled.length > 0) {
      return spaceEnabled.includes(pluginId);
    }
    return true;
  };

  const tablesEnabled = computed<boolean>(() => isPluginEnabled("core.tables"));
  const workspaceEnabled = computed<boolean>(() => isPluginEnabled("core.workspace"));

  const disabledPlugins = computed<ReadonlySet<string>>(() => {
    const set = new Set<string>();
    if (!tablesEnabled()) set.add("core.tables");
    if (!workspaceEnabled()) set.add("core.workspace");
    for (const p of spacePlugins()) {
      if (!p.enabled) set.add(p.id);
    }
    return set;
  });

  const nodeById = computed<Map<string, WorkspaceNode>>(() => {
    const map = new Map<string, WorkspaceNode>();
    for (const n of nodes()) map.set(n.id, n);
    return map;
  });

  const visibleNodes = computed<WorkspaceNode[]>(() =>
    filterWorkspaceNodes(nodes(), {
      kindFilter: kindFilter(),
      query: searchCommitted(),
      disabledPlugins: disabledPlugins(),
    }),
  );

  const pinnedNodes = computed<WorkspaceNode[]>(() =>
    visibleNodes()
      .filter((n) => n.is_pinned && !n.archived_at)
      .sort((a, b) => a.position - b.position),
  );

  const treeItems = computed<TreeItem[]>(() => buildWorkspaceTreeItems(visibleNodes()));

  const parentIdsWithChildren = computed<ReadonlySet<string>>(() => {
    const set = new Set<string>();
    const vis = visibleNodes();
    const visIds = new Set(vis.map((n) => n.id));
    for (const n of vis) {
      if (n.parent_id && visIds.has(n.parent_id) && n.parent_id !== n.id) {
        set.add(n.parent_id);
      }
    }
    return set;
  });

  const selectedNode = computed<WorkspaceNode | null>(() => {
    const id = selectedNodeId();
    if (!id) return null;
    const found = nodeById().get(id) ?? null;
    if (found && disabledPlugins().has(found.provider_plugin)) return null;
    return found;
  });

  const selectedNodeBreadcrumbs = computed<WorkspaceBreadcrumbItem[]>(() =>
    buildWorkspaceBreadcrumbs(nodes(), selectedNodeId()),
  );

  const hasOpenDialog = () =>
    createTableOpen() ||
    uploadDialogOpen() ||
    renameTarget() !== null ||
    moveTarget() !== null ||
    trashOpen();

  const activeCanvasKind = computed<
    "page" | "table" | "file" | "memory_projection" | "empty"
  >(() => {
    const sel = selectedNode();
    if (sel && !isFolderLikeWorkspaceNode(sel)) {
      if (isVirtualMemoryFileNode(sel)) return "memory_projection";
      if (sel.node_kind === "table") return tablesEnabled() ? "table" : "empty";
      if (sel.node_kind === "file") return "file";
      return "page";
    }
    const params = activeRouteParams();
    if (params.tableId && tablesEnabled()) return "table";
    if (params.fileId) return "file";
    if (params.pageId) return "page";
    if (params.workspaceKind === "table" && tablesEnabled()) return "table";
    if (params.workspaceKind === "file") return "file";
    if (params.workspaceKind === "page") return "page";
    return visibleNodes().some(
      (n) => !isFolderLikeWorkspaceNode(n) && !isVirtualMemoryFileNode(n),
    )
      ? "page"
      : "empty";
  });

  const selectedTableTargetId = computed<string | null>(() => {
    const sel = selectedNode();
    if (sel?.node_kind === "table") return extractTargetIdFromNode(sel);
    return activeRouteParams().tableId ?? null;
  });

  const selectedPageTargetId = computed<string | null>(() => {
    const sel = selectedNode();
    if (sel?.node_kind === "page") return extractTargetIdFromNode(sel);
    return activeRouteParams().pageId ?? null;
  });

  const selectedFileTargetId = computed<string | null>(() => {
    const sel = selectedNode();
    if (sel?.node_kind === "file") return extractTargetIdFromNode(sel);
    return activeRouteParams().fileId ?? null;
  });

  const ensureExpanded = (nodeId: string | null | undefined) => {
    if (!nodeId) return;
    expandedIds.update((ids) => (ids.includes(nodeId) ? ids : [...ids, nodeId]));
  };

  const toggleNodeExpanded = (nodeId: string) => {
    expandedIds.update((ids) =>
      ids.includes(nodeId) ? ids.filter((id) => id !== nodeId) : [...ids, nodeId],
    );
  };

  const persistWorkspaceLayoutNow = (spaceId: string = activeSpaceId()) => {
    if (layoutPersistTimer) {
      clearTimeout(layoutPersistTimer);
      layoutPersistTimer = null;
    }
    const payload: WorkspacePaneLayoutState = {
      sidebarWidth: lastExpandedSidebarWidth(),
      lastExpandedWidth: lastExpandedSidebarWidth(),
      sidebarCollapsed: sidebarCollapsed(),
      lastSelectedNodeId: selectedNodeId(),
    };
    void Storage.setItem(workspaceLayoutStorageKey(spaceId), JSON.stringify(payload)).catch(
      () => undefined,
    );
  };

  const schedulePersistWorkspaceLayout = (spaceId: string = activeSpaceId()) => {
    if (layoutPersistTimer) clearTimeout(layoutPersistTimer);
    layoutPersistTimer = setTimeout(() => {
      layoutPersistTimer = null;
      persistWorkspaceLayoutNow(spaceId);
    }, 180);
  };

  const restoreWorkspaceLayoutForSpace = async (spaceId: string) => {
    loadedLayoutSpaceId = spaceId;
    try {
      const raw = await Storage.getItem(workspaceLayoutStorageKey(spaceId));
      if (loadedLayoutSpaceId !== spaceId) return;
      if (!raw) {
        sidebarSeedWidth.set(WORKSPACE_SIDEBAR_DEFAULT_WIDTH);
        lastExpandedSidebarWidth.set(WORKSPACE_SIDEBAR_DEFAULT_WIDTH);
        sidebarCollapsed.set(false);
        persistedLastNodeId.set(null);
        return;
      }
      const parsed = JSON.parse(raw) as Partial<WorkspacePaneLayoutState>;
      const restoredWidth = clampWorkspaceSidebarWidth(
        typeof parsed.lastExpandedWidth === "number"
          ? parsed.lastExpandedWidth
          : typeof parsed.sidebarWidth === "number"
            ? parsed.sidebarWidth
            : WORKSPACE_SIDEBAR_DEFAULT_WIDTH,
      );
      sidebarSeedWidth.set(restoredWidth);
      lastExpandedSidebarWidth.set(restoredWidth);
      sidebarCollapsed.set(Boolean(parsed.sidebarCollapsed));
      persistedLastNodeId.set(
        typeof parsed.lastSelectedNodeId === "string" && parsed.lastSelectedNodeId
          ? parsed.lastSelectedNodeId
          : null,
      );
    } catch {
      if (loadedLayoutSpaceId !== spaceId) return;
      sidebarSeedWidth.set(WORKSPACE_SIDEBAR_DEFAULT_WIDTH);
      lastExpandedSidebarWidth.set(WORKSPACE_SIDEBAR_DEFAULT_WIDTH);
      sidebarCollapsed.set(false);
      persistedLastNodeId.set(null);
    }
  };

  /**
   * Drag / double-click handler from native `<ResizablePanel onResize>`.
   * Strictly 0ms (NEVER calls `animateLayout`) so pointer drags follow at native frame rate.
   */
  const handleSidebarPanelResize = (reportedSize: number) => {
    const resolved = resolveWorkspaceSidebarResize(reportedSize, lastExpandedSidebarWidth());
    if (resolved.collapsed) {
      lastExpandedSidebarWidth.set(resolved.lastExpandedWidth);
      sidebarCollapsed.set(true);
      persistWorkspaceLayoutNow();
      return;
    }
    lastExpandedSidebarWidth.set(resolved.lastExpandedWidth);
    schedulePersistWorkspaceLayout();
  };

  /** Explicit sidebar toggle: uses 180ms layout transition (guarded by `reduceMotion()`). */
  const toggleWorkspaceSidebar = (collapse: boolean) => {
    animateLayout(WORKSPACE_SIDEBAR_EXPLICIT_TRANSITION_MS);
    if (!collapse) {
      const targetWidth = clampWorkspaceSidebarWidth(lastExpandedSidebarWidth());
      sidebarSeedWidth.set(targetWidth);
      sidebarCollapsed.set(false);
    } else {
      sidebarCollapsed.set(true);
    }
    persistWorkspaceLayoutNow();
  };

  /** Explicit width reset back to default 272px with 180ms transition. */
  const resetWorkspaceSidebarWidth = () => {
    animateLayout(WORKSPACE_SIDEBAR_EXPLICIT_TRANSITION_MS);
    sidebarSeedWidth.set(WORKSPACE_SIDEBAR_DEFAULT_WIDTH);
    lastExpandedSidebarWidth.set(WORKSPACE_SIDEBAR_DEFAULT_WIDTH);
    sidebarCollapsed.set(false);
    persistWorkspaceLayoutNow();
  };

  const selectWorkspaceNode = (
    node: WorkspaceNode,
    syncRoute = true,
    recordHistory = true,
  ) => {
    const folderLike = isFolderLikeWorkspaceNode(node);
    selectedNodeId.set(node.id);
    if (!folderLike) {
      persistedLastNodeId.set(node.id);
      schedulePersistWorkspaceLayout();
    }
    if (recordHistory && !folderLike) {
      navHistory.update((h) => pushNavHistory(h, node.id));
    }
    if (folderLike) {
      ensureExpanded(node.id);
      return;
    }
    if (!syncRoute) return;
    if (isVirtualMemoryFileNode(node)) {
      navigate("workspace", { nodeId: node.id });
      return;
    }
    const targetId = extractTargetIdFromNode(node);
    if (node.node_kind === "table") {
      navigate("workspace", { workspaceKind: "table", tableId: targetId, nodeId: node.id });
    } else if (node.node_kind === "file") {
      navigate("workspace", { workspaceKind: "file", fileId: targetId, nodeId: node.id });
    } else {
      navigate("workspace", { workspaceKind: "page", pageId: targetId, nodeId: node.id });
    }
  };

  const handleNavBack = () => {
    const current = navHistory();
    if (!canGoBackNav(current)) return;
    const next = goBackNavHistory(current);
    navHistory.set(next);
    const targetId = getCurrentNavNodeId(next);
    if (!targetId) return;
    const target = nodeById().get(targetId);
    if (target) selectWorkspaceNode(target, true, false);
  };

  const handleNavForward = () => {
    const current = navHistory();
    if (!canGoForwardNav(current)) return;
    const next = goForwardNavHistory(current);
    navHistory.set(next);
    const targetId = getCurrentNavNodeId(next);
    if (!targetId) return;
    const target = nodeById().get(targetId);
    if (target) selectWorkspaceNode(target, true, false);
  };

  const handleNodeRowPress = (node: WorkspaceNode) => {
    if (isFolderLikeWorkspaceNode(node)) {
      selectedNodeId.set(node.id);
      toggleNodeExpanded(node.id);
    } else {
      selectWorkspaceNode(node);
    }
  };

  const pickInitialSelection = (list: WorkspaceNode[]) => {
    const disabled = disabledPlugins();
    const usable = list.filter((n) => !n.archived_at && !disabled.has(n.provider_plugin));
    const params = activeRouteParams();

    let match: WorkspaceNode | undefined;
    if (params.nodeId) {
      match = usable.find((n) => n.id === params.nodeId);
    }
    if (!match && params.tableId) {
      match = usable.find(
        (n) => n.node_kind === "table" && extractTargetIdFromNode(n) === params.tableId,
      );
    }
    if (!match && params.pageId) {
      match = usable.find(
        (n) => n.node_kind === "page" && extractTargetIdFromNode(n) === params.pageId,
      );
    }
    if (!match && params.fileId) {
      match = usable.find(
        (n) => n.node_kind === "file" && extractTargetIdFromNode(n) === params.fileId,
      );
    }
    if (!match && params.workspaceKind && params.workspaceKind !== "all") {
      match = usable.find((n) => n.node_kind === params.workspaceKind);
    }
    if (!match && selectedNodeId()) {
      match = usable.find((n) => n.id === selectedNodeId());
    }
    if (!match && persistedLastNodeId()) {
      match = usable.find((n) => n.id === persistedLastNodeId());
    }
    if (!match) {
      match =
        usable.find((n) => !isFolderLikeWorkspaceNode(n) && !isVirtualMemoryNode(n)) ??
        usable.find((n) => !isFolderLikeWorkspaceNode(n)) ??
        usable[0];
    }

    if (match) {
      selectedNodeId.set(match.id);
      if (!isFolderLikeWorkspaceNode(match)) {
        navHistory.update((h) => pushNavHistory(h, match.id));
      }
    } else {
      selectedNodeId.set(null);
    }
  };

  const loadWorkspaceTree = async (spaceId: string) => {
    loading.set(true);
    try {
      const pluginsRes = await apiClient.listPlugins(spaceId).catch(() => ({ plugins: [] }));
      spacePlugins.set(pluginsRes.plugins ?? []);
    } catch {
      spacePlugins.set([]);
    }

    let resolved: WorkspaceNode[] = [];
    let partitionedTrash: WorkspaceNode[] = [];
    let fellBack = false;
    try {
      const res = await apiClient.listWorkspaceNodes(spaceId);
      const partitioned = partitionWorkspaceTrash(res.nodes ?? []);
      resolved = partitioned.active;
      partitionedTrash = partitioned.trashed;
    } catch {
      resolved = [];
    }

    if (partitionedTrash.length > 0) {
      trashItems.set(partitionedTrash);
    }

    if (resolved.length === 0) {
      fellBack = true;
      const [kbRes, tblRes] = await Promise.all([
        apiClient.listKbTree(spaceId).catch(() => ({ nodes: [] })),
        apiClient.listTables(spaceId).catch(() => ({ tables: [] })),
      ]);
      resolved = synthesizeWorkspaceNodesFromFallback(
        spaceId,
        kbRes.nodes ?? [],
        tblRes.tables ?? [],
      );
    }

    usingFallback.set(fellBack);
    nodes.set(resolved);
    // Only auto-expand nodes that actually contain children so empty pages stay tidy until clicked
    expandedIds.set(
      resolved.filter((n) => resolved.some((c) => c.parent_id === n.id)).map((n) => n.id),
    );
    pickInitialSelection(resolved);
    loading.set(false);
  };

  effect(() => {
    const spaceId = activeSpaceId();
    const _tick = dataRefreshTick();
    void Promise.resolve().then(async () => {
      if (loadedLayoutSpaceId !== spaceId) {
        await restoreWorkspaceLayoutForSpace(spaceId);
      }
      await loadWorkspaceTree(spaceId);
    });
  });

  // React to route param changes (e.g., deep links or legacy `pages`/`tables`/`files` navigation)
  effect(() => {
    const _params = activeRouteParams();
    const list = nodes();
    void Promise.resolve().then(() => {
      if (list.length > 0) {
        pickInitialSelection(list);
      }
    });
  });

  // If `core.tables` becomes disabled while filtering by table, reset filter to all
  effect(() => {
    const enabled = tablesEnabled();
    if (!enabled && kindFilter() === "table") {
      void Promise.resolve().then(() => kindFilter.set("all"));
    }
  });

  const resolveKbFolderIdForParent = (parentNodeId: string | null): string | null => {
    if (!parentNodeId) return null;
    const parent = nodeById().get(parentNodeId);
    if (!parent) return null;
    return parent.node_kind === "folder" ? extractTargetIdFromNode(parent) : null;
  };

  const activeParentWorkspaceNodeId = (): string | null => {
    const sel = selectedNode();
    if (!sel || isVirtualMemoryNode(sel)) return null;
    if (sel.node_kind === "folder") return sel.id;
    const pid = sel.parent_id ?? null;
    if (pid && isVirtualMemoryNode(nodeById().get(pid))) return null;
    return pid;
  };

  const applyRegisteredNode = (
    registered: WorkspaceNode,
    reloadedNodes: WorkspaceNode[] | null,
  ) => {
    if (reloadedNodes && reloadedNodes.length > 0) {
      nodes.set(reloadedNodes);
      return;
    }
    nodes.update((list) =>
      list.some((n) => n.id === registered.id)
        ? list.map((n) => (n.id === registered.id ? registered : n))
        : [...list, registered],
    );
  };

  const effectiveParentWorkspaceNodeId = (explicitParentId?: string | null): string | null => {
    if (explicitParentId !== undefined) return explicitParentId;
    const pending = pendingCreateParentId();
    if (pending !== undefined) return pending;
    return activeParentWorkspaceNodeId();
  };

  /**
   * Optimistically updates a workspace node's metadata (`icon`, `cover_url`, `cover_position`,
   * `is_pinned`, `title_cache`, `parent_id`, `position`) and persists via `PATCH /api/v1/workspace/nodes/{id}`.
   * Designed for both left-tree actions and right-side Page/Table Notion chrome sync.
   */
  const handleUpdateNodeMeta = async (
    nodeId: string,
    patch: UpdateWorkspaceNodePayload,
  ): Promise<void> => {
    const existing = nodeById().get(nodeId);
    if (!existing || isVirtualMemoryNode(existing)) return;
    const seq = (metaPatchSeq.get(nodeId) ?? 0) + 1;
    metaPatchSeq.set(nodeId, seq);
    const previousSnapshot: WorkspaceNode = { ...existing };
    const optimistic: WorkspaceNode = {
      ...existing,
      ...patch,
      updated_at: new Date().toISOString(),
    };
    nodes.update((list) => list.map((n) => (n.id === nodeId ? optimistic : n)));

    if (usingFallback()) return;
    try {
      const updated = await apiClient.updateWorkspaceNode(nodeId, patch);
      if (updated && updated.id && metaPatchSeq.get(nodeId) === seq) {
        nodes.update((list) => list.map((n) => (n.id === nodeId ? { ...n, ...updated } : n)));
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        // Older server without workspace_nodes persistence: keep optimistic UI state
        return;
      }
      if (metaPatchSeq.get(nodeId) === seq) {
        nodes.update((list) => list.map((n) => (n.id === nodeId ? previousSnapshot : n)));
      }
      pushToast({
        title: err instanceof Error ? err.message : t("common.saveFailed"),
        severity: "danger",
      });
    }
  };

  const handleTogglePin = async (node: WorkspaceNode) => {
    if (isVirtualMemoryNode(node)) return;
    const nextPinned = !node.is_pinned;
    animateLayout(150);
    await handleUpdateNodeMeta(node.id, { is_pinned: nextPinned });
    pushToast({
      title: nextPinned
        ? t("workspace.toast.addedFavorite")
        : t("workspace.toast.removedFavorite"),
      severity: "neutral",
    });
  };

  const handleQuickCreatePage = async (explicitParentNodeId?: string | null) => {
    createMenuOpen.set(false);
    const spaceId = activeSpaceId();
    const title = t("workspace.untitledPage");
    const rawParentId =
      explicitParentNodeId !== undefined ? explicitParentNodeId : activeParentWorkspaceNodeId();
    const parentNodeId =
      rawParentId && isVirtualMemoryNode(nodeById().get(rawParentId)) ? null : rawParentId;
    const parentFolderId = resolveKbFolderIdForParent(parentNodeId);

    try {
      const created = await apiClient.createKbNode(spaceId, {
        title,
        kind: "page",
        parent_id: parentFolderId,
        content_markdown: "",
      });
      const fallbackNode: WorkspaceNode = {
        id: `kb:${created.id}`,
        space_id: spaceId,
        parent_id: parentNodeId,
        position: Date.now(),
        provider_plugin: "core.workspace",
        node_kind: "page",
        target_uri: `fdb://${spaceId}/page/${created.id}`,
        title_cache: created.title,
        icon: null,
        is_pinned: false,
        updated_at: created.updated_at,
      };
      const { node: registered, reloadedNodes } = await registerOrResolveWorkspaceNode({
        spaceId,
        createPayload: {
          parent_id: parentNodeId,
          provider_plugin: "core.workspace",
          node_kind: "page",
          target_uri: fallbackNode.target_uri,
          title_cache: created.title,
        },
        fallbackNode,
        usingFallback: usingFallback(),
      });
      animateLayout(160);
      applyRegisteredNode(registered, reloadedNodes);
      if (parentNodeId) ensureExpanded(parentNodeId);
      selectWorkspaceNode(registered);
      pushToast({
        title: t("workspace.createdPageToast", { title: created.title }),
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : t("common.createFailed"),
        severity: "danger",
      });
    }
  };

  const handleOpenCreateTable = (explicitParentNodeId?: string | null) => {
    createMenuOpen.set(false);
    pendingCreateParentId.set(explicitParentNodeId);
    createTableName.set("");
    createTableError.set(null);
    createTableOpen.set(true);
  };

  const handleConfirmCreateTable = async () => {
    const name = createTableName().trim();
    if (!name) {
      createTableError.set(t("tables.enterTableName"));
      return;
    }
    creatingTable.set(true);
    createTableError.set(null);
    const spaceId = activeSpaceId();
    const parentNodeId = effectiveParentWorkspaceNodeId();
    const presets = getTableStarterPresets();
    const preset = presets.find((p) => p.key === createTablePreset()) ?? presets[0];
    try {
      const created = await apiClient.createTable(spaceId, {
        name,
        fields: preset.fields,
      });
      const fallbackNode: WorkspaceNode = {
        id: `tbl:${created.id}`,
        space_id: spaceId,
        parent_id: parentNodeId,
        position: Date.now(),
        provider_plugin: "core.tables",
        node_kind: "table",
        target_uri: `fdb://${spaceId}/table/${created.id}`,
        title_cache: created.name,
        icon: null,
        is_pinned: false,
        updated_at: created.updated_at,
      };
      const { node: registered, reloadedNodes } = await registerOrResolveWorkspaceNode({
        spaceId,
        createPayload: {
          parent_id: parentNodeId,
          provider_plugin: "core.tables",
          node_kind: "table",
          target_uri: fallbackNode.target_uri,
          title_cache: created.name,
        },
        fallbackNode,
        usingFallback: usingFallback(),
      });
      animateLayout(160);
      applyRegisteredNode(registered, reloadedNodes);
      if (parentNodeId) ensureExpanded(parentNodeId);
      createTableOpen.set(false);
      pendingCreateParentId.set(undefined);
      createTableName.set("");
      selectWorkspaceNode(registered);
      pushToast({
        title: t("workspace.createdTableToast", { name: created.name }),
        severity: "success",
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("tables.createTableFailed");
      createTableError.set(msg);
      pushToast({ title: msg, severity: "danger" });
    } finally {
      creatingTable.set(false);
    }
  };

  const registerUploadedFileNode = async (
    uploaded: { id: string; title: string; updated_at: string },
    parentNodeId: string | null,
  ) => {
    const spaceId = activeSpaceId();
    const safeParentId =
      parentNodeId && isVirtualMemoryNode(nodeById().get(parentNodeId)) ? null : parentNodeId;
    const fallbackNode: WorkspaceNode = {
      id: `kb:${uploaded.id}`,
      space_id: spaceId,
      parent_id: safeParentId,
      position: Date.now(),
      provider_plugin: "core.workspace",
      node_kind: "file",
      target_uri: `fdb://${spaceId}/file/${uploaded.id}`,
      title_cache: uploaded.title,
      icon: "paperclip",
      is_pinned: false,
      updated_at: uploaded.updated_at,
    };
    const { node: registered, reloadedNodes } = await registerOrResolveWorkspaceNode({
      spaceId,
      createPayload: {
        parent_id: safeParentId,
        provider_plugin: "core.workspace",
        node_kind: "file",
        target_uri: fallbackNode.target_uri,
        title_cache: uploaded.title,
        icon: "paperclip",
      },
      fallbackNode,
      usingFallback: usingFallback(),
    });
    animateLayout(160);
    applyRegisteredNode(registered, reloadedNodes);
    if (safeParentId) ensureExpanded(safeParentId);
    pendingCreateParentId.set(undefined);
    selectWorkspaceNode(registered);
  };

  const handleTriggerUploadFile = async (explicitParentNodeId?: string | null) => {
    createMenuOpen.set(false);
    pendingCreateParentId.set(explicitParentNodeId);
    const parentNodeId = effectiveParentWorkspaceNodeId(explicitParentNodeId);
    const parentFolderId = resolveKbFolderIdForParent(parentNodeId);
    try {
      const picked = await FileDialog.openFile({
        title: t("files.uploadToSpace"),
        buttonLabel: t("files.upload"),
      });
      if (!picked) {
        pendingCreateParentId.set(undefined);
        return;
      }
      uploadingFile.set(true);
      try {
        const uploaded = await apiClient.uploadKbLocalFile(
          activeSpaceId(),
          picked,
          parentFolderId,
        );
        await registerUploadedFileNode(uploaded, parentNodeId);
        pushToast({ title: t("files.uploadedToast", { name: uploaded.title }), severity: "success" });
      } catch (err) {
        pushToast({
          title: err instanceof Error ? err.message : t("files.uploadFailed"),
          severity: "danger",
        });
      } finally {
        uploadingFile.set(false);
      }
    } catch {
      uploadFilePath.set("");
      uploadFileError.set(null);
      uploadDialogOpen.set(true);
    }
  };

  const handleConfirmUploadFilePath = async () => {
    const rawPath = uploadFilePath().trim();
    if (!rawPath) {
      uploadFileError.set(t("files.enterPath"));
      return;
    }
    uploadingFile.set(true);
    uploadFileError.set(null);
    const parentNodeId = effectiveParentWorkspaceNodeId();
    const parentFolderId = resolveKbFolderIdForParent(parentNodeId);
    try {
      const uploaded = await apiClient.uploadKbLocalFile(
        activeSpaceId(),
        rawPath,
        parentFolderId,
      );
      await registerUploadedFileNode(uploaded, parentNodeId);
      uploadDialogOpen.set(false);
      uploadFilePath.set("");
      pushToast({ title: t("files.uploadedToast", { name: uploaded.title }), severity: "success" });
    } catch (err) {
      uploadFileError.set(err instanceof Error ? err.message : t("files.uploadFailed"));
    } finally {
      uploadingFile.set(false);
    }
  };

  const handleCopyNodeLink = async (node: WorkspaceNode) => {
    const uri =
      node.target_uri ||
      `fdb://${node.space_id}/${node.node_kind}/${extractTargetIdFromNode(node)}`;
    try {
      await copyTextToClipboard(uri);
    } catch {
      // Headless runtimes without OS pasteboard still show confirmation
    }
    pushToast({
      title: t("workspace.toast.copiedLink"),
      description: uri,
      severity: "success",
    });
  };

  const handleDuplicateNode = async (node: WorkspaceNode) => {
    if (isVirtualMemoryNode(node)) return;
    const spaceId = activeSpaceId();
    const baseTitle = node.title_cache || t("pages.untitled");
    const copyTitle = `${baseTitle} (${t("workspace.copySuffix")})`;
    let duplicated: WorkspaceNode | null = null;

    if (!usingFallback()) {
      try {
        duplicated = await apiClient.duplicateWorkspaceNode(node.id);
      } catch (err) {
        // Older server returning 404 falls back to local page/node duplication
        if (!(err instanceof ApiError && err.status === 404)) {
          // Try local fallback on network/405/501 as well only when clearly unsupported
          if (err instanceof ApiError && err.status !== 405 && err.status !== 501) {
            pushToast({
              title: err.message || t("common.createFailed"),
              severity: "danger",
            });
            return;
          }
        }
      }
    }

    if (!duplicated) {
      const parentNodeId = node.parent_id ?? null;
      const parentFolderId = resolveKbFolderIdForParent(parentNodeId);
      try {
        if (node.node_kind === "page") {
          const origDoc = await apiClient
            .getKbNode(extractTargetIdFromNode(node))
            .catch(() => null);
          const created = await apiClient.createKbNode(spaceId, {
            title: copyTitle,
            kind: "page",
            parent_id: parentFolderId,
            content_markdown: origDoc?.content_markdown ?? "",
          });
          const localCopy: WorkspaceNode = {
            id: `kb:${created.id}`,
            space_id: spaceId,
            parent_id: parentNodeId,
            position: node.position + 1,
            provider_plugin: "core.workspace",
            node_kind: "page",
            target_uri: `fdb://${spaceId}/page/${created.id}`,
            title_cache: created.title,
            icon: node.icon ?? null,
            cover_url: node.cover_url ?? null,
            cover_position: node.cover_position,
            is_pinned: false,
            updated_at: created.updated_at,
          };
          const { node: resolvedCopy } = await registerOrResolveWorkspaceNode({
            spaceId,
            createPayload: {
              parent_id: parentNodeId,
              position: node.position + 1,
              provider_plugin: "core.workspace",
              node_kind: "page",
              target_uri: localCopy.target_uri,
              title_cache: created.title,
              icon: node.icon ?? null,
              cover_url: node.cover_url ?? null,
              cover_position: node.cover_position,
            },
            fallbackNode: localCopy,
            usingFallback: usingFallback(),
          });
          duplicated = resolvedCopy;
        } else {
          const nowIso = new Date().toISOString();
          duplicated = {
            ...node,
            id: `${node.id}-copy-${Date.now().toString(36)}`,
            title_cache: copyTitle,
            position: node.position + 1,
            is_pinned: false,
            updated_at: nowIso,
          };
        }
      } catch (err) {
        pushToast({
          title: err instanceof Error ? err.message : t("common.createFailed"),
          severity: "danger",
        });
        return;
      }
    }

    animateLayout(160);
    nodes.update((list) => [...list, duplicated as WorkspaceNode]);
    if (duplicated.parent_id) ensureExpanded(duplicated.parent_id);
    selectWorkspaceNode(duplicated);
    pushToast({
      title: t("workspace.toast.duplicated", { title: duplicated.title_cache || copyTitle }),
      severity: "success",
    });
  };

  const handleOpenRename = (node: WorkspaceNode) => {
    if (isVirtualMemoryNode(node)) return;
    renameTarget.set(node);
    renameValue.set(node.title_cache || "");
    renameError.set(null);
  };

  const handleConfirmRename = async () => {
    const target = renameTarget();
    if (!target) return;
    const nextTitle = renameValue().trim();
    if (!nextTitle) {
      renameError.set(t("pages.enterName"));
      return;
    }
    renamingNode.set(true);
    renameError.set(null);
    try {
      await handleUpdateNodeMeta(target.id, { title_cache: nextTitle });
      // Best-effort sync underlying KB / Table resource title
      const rawId = extractTargetIdFromNode(target);
      if (target.node_kind === "page") {
        void apiClient.saveKbPage(rawId, { title: nextTitle }).catch(() => {});
      } else if (target.node_kind === "folder") {
        void apiClient.updateKbFolder(rawId, { name: nextTitle }).catch(() => {});
      } else if (target.node_kind === "table") {
        void apiClient.updateTable(rawId, { name: nextTitle }).catch(() => {});
      }
      renameTarget.set(null);
      renameValue.set("");
      pushToast({
        title: t("workspace.toast.renamed", { title: nextTitle }),
        severity: "success",
      });
    } finally {
      renamingNode.set(false);
    }
  };

  const handleOpenMove = (node: WorkspaceNode) => {
    if (isVirtualMemoryNode(node)) return;
    moveTarget.set(node);
  };

  const handleConfirmMove = async (targetParentId: string | null) => {
    const target = moveTarget();
    if (!target) return;
    if (isDescendantOrSelf(nodes(), targetParentId, target.id)) {
      pushToast({ title: t("workspace.moveDialog.cycleError"), severity: "warning" });
      return;
    }
    movingNode.set(true);
    try {
      animateLayout(160);
      await handleUpdateNodeMeta(target.id, { parent_id: targetParentId });
      if (targetParentId) ensureExpanded(targetParentId);
      moveTarget.set(null);
      pushToast({
        title: t("workspace.toast.moved", { title: target.title_cache || t("pages.untitled") }),
        severity: "success",
      });
    } finally {
      movingNode.set(false);
    }
  };

  const handleReorderSibling = async (node: WorkspaceNode, direction: "up" | "down") => {
    if (isVirtualMemoryNode(node)) return;
    const items = computeSiblingReorderItems(nodes(), node.id, direction);
    if (!items || items.length === 0) return;

    const prevNodes = nodes();
    const posById = new Map<string, number>();
    for (const item of items) posById.set(item.id, item.position);

    animateLayout(140);
    nodes.update((list) =>
      list.map((n) => (posById.has(n.id) ? { ...n, position: posById.get(n.id) ?? n.position } : n)),
    );

    if (usingFallback()) return;
    try {
      const res = await apiClient.reorderWorkspaceNodes(activeSpaceId(), items);
      if (res.nodes && res.nodes.length > 0) {
        const serverPos = new Map(res.nodes.map((n) => [n.id, n.position]));
        nodes.update((list) =>
          list.map((n) =>
            serverPos.has(n.id) ? { ...n, position: serverPos.get(n.id) ?? n.position } : n,
          ),
        );
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return;
      nodes.set(prevNodes);
      pushToast({
        title: err instanceof Error ? err.message : t("common.saveFailed"),
        severity: "danger",
      });
    }
  };

  const isValidTreeDrop = (
    draggedId: string,
    targetId: string,
    position: TreeDropPosition,
  ): boolean => {
    const all = nodes();
    if (!canDropWorkspaceNode(all, draggedId, targetId, position)) return false;
    if (position === "inside") {
      const target = nodeById().get(targetId);
      if (!target || target.node_kind === "file" || isVirtualMemoryNode(target)) return false;
    }
    return true;
  };

  const handleDropNode = async (
    draggedId: string,
    targetId: string,
    position: TreeDropPosition,
  ) => {
    if (!isValidTreeDrop(draggedId, targetId, position)) return;
    const rawItems = buildReorderItemsAfterDrop(nodes(), draggedId, targetId, position);
    if (!rawItems || rawItems.length === 0) return;

    const reorderItems: ReorderWorkspaceNodeItem[] = rawItems.map((item) => ({
      id: item.id,
      parent_id: item.parent_id,
      position: (item.sort_order + 1) * 1000,
    }));

    const prevNodes = nodes();
    const patchById = new Map(reorderItems.map((item) => [item.id, item]));
    const changed = prevNodes.some((n) => {
      const patch = patchById.get(n.id);
      if (!patch) return false;
      return (n.parent_id ?? null) !== (patch.parent_id ?? null) || n.position !== patch.position;
    });
    if (!changed) return;

    const draggedPatch = patchById.get(draggedId);
    const destParentId = draggedPatch?.parent_id ?? null;

    animateLayout(140);
    nodes.update((list) =>
      list.map((n) => {
        const update = patchById.get(n.id);
        return update
          ? { ...n, parent_id: update.parent_id ?? null, position: update.position }
          : n;
      }),
    );
    if (destParentId) ensureExpanded(destParentId);

    if (usingFallback()) return;
    try {
      const res = await apiClient.reorderWorkspaceNodes(activeSpaceId(), reorderItems);
      if (res.nodes && res.nodes.length > 0) {
        const serverMap = new Map(res.nodes.map((n) => [n.id, n]));
        nodes.update((list) =>
          list.map((n) => {
            const srv = serverMap.get(n.id);
            return srv ? { ...n, parent_id: srv.parent_id ?? null, position: srv.position } : n;
          }),
        );
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return;
      nodes.set(prevNodes);
      pushToast({
        title: err instanceof Error ? err.message : t("common.saveFailed"),
        severity: "danger",
      });
    }
  };

  const resetTreeDrag = () => {
    dragCandidateId = null;
    draggingNodeId.set(null);
    dropTarget.set(null);
  };

  const finishTreeDrop = () => {
    const draggedId = draggingNodeId();
    const target = dropTarget();
    resetTreeDrag();
    if (draggedId && target) {
      void handleDropNode(draggedId, target.targetId, target.position);
    }
  };

  const loadTrashNodes = async () => {
    trashLoading.set(true);
    trashError.set(null);
    try {
      const list = await listWorkspaceTrashNodes(activeSpaceId());
      trashItems.set(list);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        // Keep any archived nodes partitioned from listWorkspaceNodes
      } else {
        trashError.set(
          err instanceof Error ? err.message : isEn() ? "Failed to load trash" : "加载回收站失败",
        );
      }
    } finally {
      trashLoading.set(false);
    }
  };

  const handleOpenTrash = () => {
    openContextMenuKey.set(null);
    openMorePopoverNodeId.set(null);
    openRowCreatePopoverNodeId.set(null);
    trashOpen.set(true);
    void loadTrashNodes();
  };

  const handleRestoreTrashNode = async (item: TrashNodeItem) => {
    trashBusyNodeId.set(item.id);
    trashError.set(null);
    try {
      const restored = await restoreWorkspaceTrashNode(activeSpaceId(), item.id);
      trashItems.update((list) => list.filter((n) => n.id !== item.id));
      animateLayout(160);
      nodes.update((list) => {
        if (list.some((n) => n.id === restored.id)) {
          return list.map((n) => (n.id === restored.id ? restored : n));
        }
        return [...list, restored];
      });
      if (restored.parent_id) ensureExpanded(restored.parent_id);
      selectWorkspaceNode(restored);
      pushToast({
        title: isEn()
          ? `Restored "${restored.title_cache || item.title_cache}"`
          : `已还原「${restored.title_cache || item.title_cache}」`,
        severity: "success",
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("common.saveFailed");
      trashError.set(msg);
      pushToast({ title: msg, severity: "danger" });
    } finally {
      trashBusyNodeId.set(null);
    }
  };

  const handlePermanentDeleteTrashNode = async (item: TrashNodeItem) => {
    trashBusyNodeId.set(item.id);
    trashError.set(null);
    try {
      await permanentDeleteWorkspaceTrashNode(activeSpaceId(), item.id);
      trashItems.update((list) => list.filter((n) => n.id !== item.id));
      pushToast({
        title: isEn()
          ? `Permanently deleted "${item.title_cache}"`
          : `已永久删除「${item.title_cache}」`,
        severity: "neutral",
      });
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : isEn() ? "Failed to delete item" : "永久删除失败";
      trashError.set(msg);
      pushToast({ title: msg, severity: "danger" });
    } finally {
      trashBusyNodeId.set(null);
    }
  };

  const handleConvertPageToTable = async (pageId: string) => {
    if (!tablesEnabled()) {
      pushToast({ title: t("workspace.tableDisabledNotice"), severity: "warning" });
      return;
    }
    const spaceId = activeSpaceId();
    const pageNode =
      (selectedNode()?.node_kind === "page" ? selectedNode() : null) ??
      nodes().find((n) => n.node_kind === "page" && extractTargetIdFromNode(n) === pageId) ??
      null;
    const parentNodeId = pageNode?.parent_id ?? null;
    const rawTitle = (pageNode?.title_cache ?? "").trim();
    const isUntitled =
      !rawTitle ||
      rawTitle === t("workspace.untitledPage") ||
      rawTitle === t("pages.untitled");
    const tableName = isUntitled
      ? isEn()
        ? "Untitled Table"
        : "无标题多维表"
      : rawTitle;
    const presets = getTableStarterPresets();
    const starter = presets.find((p) => p.key === "tasks") ?? presets[0];

    try {
      const created = await apiClient.createTable(spaceId, {
        name: tableName,
        fields: starter.fields,
      });
      const fallbackTableNode: WorkspaceNode = {
        id: `tbl:${created.id}`,
        space_id: spaceId,
        parent_id: parentNodeId,
        position: pageNode?.position ?? Date.now(),
        provider_plugin: "core.tables",
        node_kind: "table",
        target_uri: `fdb://${spaceId}/table/${created.id}`,
        title_cache: created.name,
        icon: pageNode?.icon ?? null,
        is_pinned: pageNode?.is_pinned ?? false,
        updated_at: created.updated_at,
      };
      const { node: registered } = await registerOrResolveWorkspaceNode({
        spaceId,
        createPayload: {
          parent_id: parentNodeId,
          position: pageNode?.position,
          provider_plugin: "core.tables",
          node_kind: "table",
          target_uri: fallbackTableNode.target_uri,
          title_cache: created.name,
          icon: pageNode?.icon ?? null,
        },
        fallbackNode: fallbackTableNode,
        usingFallback: usingFallback(),
      });

      // Remove the replaced empty page node (best-effort server cleanup)
      if (pageNode) {
        const rawDocId = extractTargetIdFromNode(pageNode);
        if (!usingFallback()) {
          void apiClient.deleteWorkspaceNode(pageNode.id).catch(() => {});
        } else {
          void apiClient.deleteKbNode(rawDocId, "page").catch(() => {});
        }
      }

      animateLayout(160);
      nodes.update((list) => {
        const withoutOld = pageNode ? list.filter((n) => n.id !== pageNode.id) : list;
        return [...withoutOld, registered];
      });
      if (parentNodeId) ensureExpanded(parentNodeId);
      selectWorkspaceNode(registered);
      pushToast({
        title: isEn()
          ? `Converted to table "${created.name}"`
          : `已原地转换为多维表「${created.name}」`,
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : t("tables.createTableFailed"),
        severity: "danger",
      });
    }
  };

  const handleRunAiPipeline = (node: WorkspaceNode) => {
    if (isVirtualMemoryNode(node)) return;
    const title = node.title_cache || t("pages.untitled");
    const uri =
      node.target_uri ||
      `fdb://${node.space_id}/${node.node_kind}/${extractTargetIdFromNode(node)}`;
    const prompt = isEn()
      ? `Run the end-to-end FDBase knowledge pipeline on "${title}" (${node.node_kind}, ${uri}): 1) Extract key structured facts, 2) Propose structured rows for a multidimensional table (require HITL approval before writing), 3) Draft a concise summary page linked back to ${uri}, and 4) Prepare a Home Bento summary card for pinning.`
      : `请针对「${title}」（类型：${node.node_kind}，URI：${uri}）执行端到端知识流管道：1）提炼关键结构化信息；2）整理为多维表记录草案并在写入前发起 HITL 审批；3）生成关联回 ${uri} 的汇总文档页；4）输出可固定到首页 Bento 画布的摘要卡片。`;
    pushToast({
      title: isEn() ? `Dispatched AI pipeline for "${title}"` : `已派发「${title}」AI 知识流管道`,
      severity: "success",
    });
    navigate("agent", { initialPrompt: prompt });
  };

  const commitServerDelete = (snapshot: WorkspaceNode) => {
    if (!usingFallback()) {
      void apiClient.deleteWorkspaceNode(snapshot.id).catch(() => {});
      return;
    }
    const rawId = extractTargetIdFromNode(snapshot);
    if (snapshot.node_kind === "table") {
      void apiClient.deleteTable(rawId).catch(() => {});
    } else if (snapshot.node_kind === "folder") {
      void apiClient.deleteKbNode(rawId, "folder").catch(() => {});
    } else if (snapshot.node_kind === "file") {
      void apiClient.deleteKbNode(rawId, "file").catch(() => {});
    } else {
      void apiClient.deleteKbNode(rawId, "page").catch(() => {});
    }
  };

  const handleDeleteNode = (node: WorkspaceNode) => {
    if (isVirtualMemoryNode(node)) return;
    const snapshot: WorkspaceNode = { ...node };
    const prevIdx = nodes().findIndex((n) => n.id === node.id);
    animateLayout(160);
    nodes.update((list) => list.filter((n) => n.id !== node.id));
    navHistory.update((h) => pruneNavHistory(h, new Set(nodes().map((n) => n.id))));
    if (selectedNodeId() === node.id) {
      const remaining = nodes();
      const nextSel =
        remaining.find((n) => !isFolderLikeWorkspaceNode(n) && !isVirtualMemoryNode(n)) ??
        remaining.find((n) => !isFolderLikeWorkspaceNode(n)) ??
        remaining[0] ??
        null;
      selectedNodeId.set(nextSel ? nextSel.id : null);
    }

    pendingDeletes.schedule(snapshot.id, () => commitServerDelete(snapshot), 6200);

    toastUndo(
      t("workspace.toast.deleted", { title: snapshot.title_cache || t("pages.untitled") }),
      () => {
        const canceledBeforeFlush = pendingDeletes.cancel(snapshot.id);
        if (!canceledBeforeFlush && !usingFallback()) {
          void restoreWorkspaceTrashNode(snapshot.space_id, snapshot.id).catch(() => {});
        }
        if (isUnmounted) return;
        animateLayout(160);
        nodes.update((list) => {
          if (list.some((n) => n.id === snapshot.id)) return list;
          const next = [...list];
          const idx = prevIdx >= 0 && prevIdx <= next.length ? prevIdx : 0;
          next.splice(idx, 0, snapshot);
          return next;
        });
      },
    );
  };

  // Reserved metadata sync bridge for right-side Notion chrome (see `WorkspaceCanvasMetaBridge`)
  const canvasMetaBridge = computed<WorkspaceCanvasMetaBridge>(() => ({
    workspaceNode: selectedNode(),
    breadcrumbs: selectedNodeBreadcrumbs(),
    onUpdateNodeMeta: handleUpdateNodeMeta,
    onSelectBreadcrumb: (nodeId: string) => {
      const target = nodeById().get(nodeId);
      if (target) selectWorkspaceNode(target);
    },
    onCopyLink: () => {
      const sel = selectedNode();
      if (sel) void handleCopyNodeLink(sel);
    },
    onDuplicate: () => {
      const sel = selectedNode();
      if (sel) void handleDuplicateNode(sel);
    },
    onDelete: () => {
      const sel = selectedNode();
      if (sel) handleDeleteNode(sel);
    },
  }));

  // Keyboard shortcuts (`Escape`, `⌘D`, `⌘⇧R`, `⌘⇧P`, `⌘[`, `⌘]`)
  const unbindEscape = keymap.bind(
    "escape",
    () => {
      if (draggingNodeId()) {
        resetTreeDrag();
      } else if (openContextMenuKey()) {
        openContextMenuKey.set(null);
      } else if (openMorePopoverNodeId()) {
        openMorePopoverNodeId.set(null);
      } else if (openRowCreatePopoverNodeId()) {
        openRowCreatePopoverNodeId.set(null);
      } else if (searchOpen()) {
        animateLayout(180);
        searchOpen.set(false);
        searchRaw.set("");
        searchCommitted.set("");
      } else if (createMenuOpen()) {
        createMenuOpen.set(false);
      }
    },
    { when: "always" },
  );

  const unbindWorkspaceShortcuts = registerWorkspaceShortcuts({
    isBlocked: () => hasOpenDialog(),
    duplicate: () => {
      const sel = selectedNode();
      if (sel) void handleDuplicateNode(sel);
    },
    rename: () => {
      const sel = selectedNode();
      if (sel) handleOpenRename(sel);
    },
    moveTo: () => {
      const sel = selectedNode();
      if (sel) handleOpenMove(sel);
    },
    navBack: () => handleNavBack(),
    navForward: () => handleNavForward(),
  });

  cleanup(() => {
    isUnmounted = true;
    unbindEscape();
    unbindWorkspaceShortcuts();
    if (layoutPersistTimer) {
      clearTimeout(layoutPersistTimer);
      layoutPersistTimer = null;
    }
    // Flush any pending undo-delete server calls immediately on unmount so deleted nodes never resurrect
    pendingDeletes.flushAll();
  });

  let lastNewSeq = newItemRequest().seq;
  effect(() => {
    const req = newItemRequest();
    if (req.seq !== lastNewSeq) {
      lastNewSeq = req.seq;
      if (req.route === "workspace") {
        void Promise.resolve().then(() => {
          if (activeCanvasKind() === "table" && tablesEnabled()) {
            handleOpenCreateTable(undefined);
          } else {
            void handleQuickCreatePage();
          }
        });
      }
    }
  });

  const filterCapsules = computed<
    { key: WorkspaceFilterKind; label: string; testID: string }[]
  >(() => {
    const items: { key: WorkspaceFilterKind; label: string; testID: string }[] = [
      { key: "all", label: t("workspace.filter.all"), testID: "workspace-filter-all" },
      { key: "page", label: t("workspace.filter.page"), testID: "workspace-filter-page" },
    ];
    if (tablesEnabled()) {
      items.push({
        key: "table",
        label: t("workspace.filter.table"),
        testID: "workspace-filter-table",
      });
    }
    items.push({
      key: "file",
      label: t("workspace.filter.file"),
      testID: "workspace-filter-file",
    });
    return items;
  });

  const resourcePlugins = computed<PluginItem[]>(() =>
    spacePlugins().filter(
      (p) =>
        p.enabled &&
        p.id !== "core.tables" &&
        p.id !== "core.workspace" &&
        (p.id.startsWith("ext.") ||
          p.category === "knowledge" ||
          p.category === "workspace_resource"),
    ),
  );

  const iconForResourcePlugin = (plugin: PluginItem): ToneIconName => {
    const id = `${plugin.id} ${plugin.module_id ?? ""}`.toLowerCase();
    if (id.includes("photo") || id.includes("image")) return "image";
    if (id.includes("audio") || id.includes("meeting")) return "mic";
    if (id.includes("calendar")) return "calendar";
    if (id.includes("video")) return "layers";
    if (id.includes("board") || id.includes("whiteboard")) return "palette";
    return "blocks";
  };

  const handleCreateResourcePluginNode = async (
    plugin: PluginItem,
    explicitParentNodeId?: string | null,
  ) => {
    createMenuOpen.set(false);
    const spaceId = activeSpaceId();
    const parentNodeId =
      explicitParentNodeId !== undefined ? explicitParentNodeId : activeParentWorkspaceNodeId();
    const rawKind = (plugin.module_id || plugin.id.replace(/^ext\./, "") || "page")
      .trim()
      .toLowerCase();
    const title = plugin.name || rawKind;
    const iconName = iconForResourcePlugin(plugin);
    const fallbackNode: WorkspaceNode = {
      id: `${plugin.id}:${Date.now().toString(36)}`,
      space_id: spaceId,
      parent_id: parentNodeId,
      position: Date.now(),
      provider_plugin: plugin.id,
      node_kind: rawKind,
      target_uri: `fdb://${spaceId}/${rawKind}/${Date.now().toString(36)}`,
      title_cache: title,
      icon: iconName,
      is_pinned: false,
      updated_at: new Date().toISOString(),
    };
    let registered = fallbackNode;
    if (!usingFallback()) {
      try {
        registered = await apiClient.createWorkspaceNode(spaceId, {
          parent_id: parentNodeId,
          provider_plugin: plugin.id,
          node_kind: rawKind,
          target_uri: fallbackNode.target_uri,
          title_cache: title,
          icon: iconName,
        });
      } catch {
        // keep optimistic node when backend plugin node creation is unavailable
      }
    }
    animateLayout(160);
    nodes.update((list) => [...list, registered]);
    if (parentNodeId) ensureExpanded(parentNodeId);
    selectWorkspaceNode(registered);
    pushToast({
      title: isEn() ? `Created "${title}"` : `已新建「${title}」`,
      severity: "success",
    });
  };

  const buildExtraCreateOptions = (parentNodeId: string | null): CreateNodeMenuOption[] =>
    resourcePlugins().map((plugin) => ({
      id: plugin.id,
      icon: iconForResourcePlugin(plugin),
      title: plugin.name,
      description: plugin.description || undefined,
      testID: `workspace-create-plugin-${plugin.id}`,
      onSelect: () => void handleCreateResourcePluginNode(plugin, parentNodeId),
    }));

  const selectedPageChromeMeta = computed<PageChromeMeta | null>(() => {
    const sel = selectedNode();
    if (!sel || sel.node_kind !== "page") return null;
    return {
      icon: sel.icon ?? null,
      coverUrl: sel.cover_url ?? null,
      coverPosition: sel.cover_position ?? 0.5,
      isPinned: sel.is_pinned,
      updatedAt: sel.updated_at ?? null,
      shareUri: sel.target_uri ?? null,
    };
  });

  const selectedTableChromeMeta = computed<PageChromeMeta | null>(() => {
    const sel = selectedNode();
    if (!sel || sel.node_kind !== "table") return null;
    return {
      icon: sel.icon ?? null,
      coverUrl: sel.cover_url ?? null,
      coverPosition: sel.cover_position ?? 0.5,
      isPinned: sel.is_pinned,
      updatedAt: sel.updated_at ?? null,
      shareUri: sel.target_uri ?? null,
    };
  });

  const popoverSlideBottom = () => MOTION.popoverSlide("bottom");

  return (
    <View class="flex-1 flex-row bg-background overflow-hidden" testID="workspace-view">
      {/* ZC-17: Compact expand rail when sidebar is collapsed (explicit 180ms restore, zero dead ends) */}
      <If when={sidebarCollapsed()}>
        <View
          class="w-10 bg-sidebar border-r border-border flex-col items-center py-2.5 gap-1.5 shrink-0"
          testID="workspace-sidebar-collapsed-rail"
        >
          <Button
            testID="workspace-sidebar-expand-btn"
            accessibilityLabel={isEn() ? "Expand workspace sidebar" : "展开工作区侧栏"}
            tooltip={<ToneTooltip label={isEn() ? "Expand sidebar" : "展开侧栏"} placement="right" />}
            style={resolveMotionStyle(MOTION.press)}
            class="h-7 w-7 rounded-sm items-center justify-center hover:bg-tint-field active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring"
            onPress={() => toggleWorkspaceSidebar(false)}
          >
            <ToneIcon name="panel-left" size={14} class="tint-ink-secondary" />
          </Button>
          <If when={lastExpandedSidebarWidth() !== WORKSPACE_SIDEBAR_DEFAULT_WIDTH}>
            <Button
              testID="workspace-sidebar-reset-width-btn"
              accessibilityLabel={isEn() ? "Reset sidebar width" : "重置侧栏宽度"}
              tooltip={
                <ToneTooltip label={isEn() ? "Reset default width" : "恢复默认宽度"} placement="right" />
              }
              style={resolveMotionStyle(MOTION.press)}
              class="h-7 w-7 rounded-sm items-center justify-center hover:bg-tint-field active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring"
              onPress={() => resetWorkspaceSidebarWidth()}
            >
              <ToneIcon name="rotate-ccw" size={13} class="tint-ink-tertiary" />
            </Button>
          </If>
        </View>
      </If>

      {/* ZC-17: Native ResizablePanelGroup (0ms drag, magnetic snap-collapse <148px, double-click reset) */}
      <ResizablePanelGroup
        axis="horizontal"
        class="flex-1 min-w-0 overflow-hidden"
        testID="workspace-split-group"
        handleAccessibilityLabel={
          isEn()
            ? "Resize workspace sidebar (double-click to reset)"
            : "拖拽调整工作区侧栏宽度（双击复位）"
        }
        handleClass="w-[1px] bg-border group-hover:w-[2px] group-hover:bg-outline group-active:w-[2px] group-active:bg-ring group-focus-visible:w-[2px] group-focus-visible:bg-ring"
        handleThumbClass="h-6 w-[3px] rounded-full bg-ink-tertiary opacity-0 group-hover:opacity-60 group-active:opacity-100"
        renderHandle={(ctx: ResizeHandleContext) => (
          <View
            testID="workspace-split-handle"
            class={`h-full ${
              ctx.state === "dragging" || ctx.state === "pressed"
                ? "w-[2px] bg-ring"
                : ctx.state === "hovered"
                  ? "w-[2px] bg-outline"
                  : "w-[1px] bg-border"
            }`}
          />
        )}
      >
        {/* Left Unified Knowledge Workspace Tree Panel */}
        <ResizablePanel
          testID="workspace-sidebar-panel"
          size={sidebarSeedWidth()}
          minSize={WORKSPACE_SIDEBAR_DRAG_MIN_WIDTH}
          maxSize={WORKSPACE_SIDEBAR_MAX_WIDTH}
          fixed={true}
          visible={!sidebarCollapsed()}
          class="bg-sidebar flex-col overflow-hidden"
          onResize={({ size }) => handleSidebarPanelResize(size)}
        >
        {/* Clean Notion-style top bar: h-[46px] flush with right WorkspacePageChrome */}
        <View
          class="h-[46px] px-3.5 border-b border-border flex-row items-center justify-between gap-2 shrink-0"
          testID="workspace-sidebar-topbar"
        >
          <View class="flex-row items-center gap-1 min-w-0 flex-1">
            <Text class="text-base font-semibold text-foreground truncate">
              {t("workspace.title")}
            </Text>
            <View class="flex-row items-center gap-0.5 shrink-0 ml-1" testID="workspace-nav-history">
              <Button
                testID="workspace-nav-back"
                accessibilityLabel={isEn() ? "Back" : "后退"}
                tooltip={<ToneTooltip label={isEn() ? "Back" : "后退"} shortcut="⌘[" />}
                disabled={!canGoBackNav(navHistory())}
                style={resolveMotionStyle(MOTION.press)}
                class="h-6 w-6 rounded-sm items-center justify-center hover:bg-tint-field active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-35"
                onPress={() => handleNavBack()}
              >
                <ToneIcon name="chevron-left" size={13} class="tint-ink-secondary" />
              </Button>
              <Button
                testID="workspace-nav-forward"
                accessibilityLabel={isEn() ? "Forward" : "前进"}
                tooltip={<ToneTooltip label={isEn() ? "Forward" : "前进"} shortcut="⌘]" />}
                disabled={!canGoForwardNav(navHistory())}
                style={resolveMotionStyle(MOTION.press)}
                class="h-6 w-6 rounded-sm items-center justify-center hover:bg-tint-field active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-35"
                onPress={() => handleNavForward()}
              >
                <ToneIcon name="chevron-right" size={13} class="tint-ink-secondary" />
              </Button>
            </View>
          </View>

          <View class="flex-row items-center gap-1 shrink-0">
            <Button
              testID="workspace-search-toggle"
              accessibilityLabel={t("workspace.search")}
              tooltip={<ToneTooltip label={t("workspace.search")} />}
              style={resolveMotionStyle(MOTION.press)}
              class={`h-7 w-7 rounded-full items-center justify-center active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring ${
                searchOpen() ? "bg-tint-strong" : "hover:bg-tint-field"
              }`}
              onPress={() => {
                animateLayout(180);
                const next = !searchOpen();
                searchOpen.set(next);
                if (!next) {
                  searchRaw.set("");
                  searchCommitted.set("");
                  kindFilter.set("all");
                }
              }}
            >
              <ToneIcon name="search" size={14} />
            </Button>

            <Popover
              open={createMenuOpen()}
              placement="bottom"
              align="end"
              offset={6}
              popupStyle={popoverSlideBottom().style}
              popupStartingClass={popoverSlideBottom().startingClass}
              popupEndingClass={popoverSlideBottom().endingClass}
              popupClass="w-[248px] rounded-lg bg-panel border border-outline shadow-tone-m p-1.5"
              onOpenChange={({ open }) => {
                if (open) {
                  openContextMenuKey.set(null);
                  openMorePopoverNodeId.set(null);
                  openRowCreatePopoverNodeId.set(null);
                }
                createMenuOpen.set(open);
              }}
              trigger={
                <Button
                  testID="workspace-create-menu-btn"
                  accessibilityLabel={t("workspace.newMenu")}
                  tooltip={<ToneTooltip label={t("workspace.newMenu")} shortcut="⌘N" />}
                  style={resolveMotionStyle(MOTION.press)}
                  class="h-7 w-7 rounded-full items-center justify-center hover:bg-tint-field active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring"
                >
                  <ToneIcon name="plus" size={15} class="tint-foreground" />
                </Button>
              }
            >
              <CreateNodeMenu
                kbEnabled={workspaceEnabled()}
                tablesEnabled={tablesEnabled()}
                filesEnabled={workspaceEnabled()}
                extraOptions={buildExtraCreateOptions(null)}
                onCreatePage={() => void handleQuickCreatePage(null)}
                onCreateTable={() => handleOpenCreateTable(null)}
                onUploadFile={() => void handleTriggerUploadFile(null)}
                onClose={() => createMenuOpen.set(false)}
              />
            </Popover>

            <Button
              testID="workspace-sidebar-collapse-btn"
              accessibilityLabel={isEn() ? "Collapse workspace sidebar" : "收起工作区侧栏"}
              tooltip={<ToneTooltip label={isEn() ? "Collapse sidebar" : "收起侧栏"} />}
              style={resolveMotionStyle(MOTION.press)}
              class="h-7 w-7 rounded-full items-center justify-center hover:bg-tint-field active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring"
              onPress={() => toggleWorkspaceSidebar(true)}
            >
              <ToneIcon name="panel-left" size={14} class="tint-ink-secondary" />
            </Button>
          </View>
        </View>

        {/* On-demand Search & Kind Filter (progressive disclosure: clean Notion/Feishu tree by default) */}
        <If when={searchOpen()}>
          <View class="px-3 pt-2 pb-2 gap-1.5">
            <ToneInput
              value={searchRaw()}
              placeholder={t("workspace.searchPlaceholder")}
              autoFocus={true}
              testID="workspace-tree-search"
              onChange={(v) => searchRaw.set(v)}
              onCommittedChange={(v) => searchCommitted.set(v)}
            />
            <View
              class="flex-row items-center gap-1"
              accessibilityLabel={t("workspace.filterA11y")}
              testID="workspace-filter-bar"
            >
              <Each of={filterCapsules()} key={(c) => c.key}>
                {(capsule) => {
                  const active = () => kindFilter() === capsule().key;
                  return (
                    <Button
                      testID={capsule().testID}
                      selected={active()}
                      style={MOTION.press}
                      class={`px-2 py-0.5 rounded-full active:scale-[0.97] focus-visible:outline-2 focus-visible:outline-ring ${
                        active() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
                      }`}
                      onPress={() => {
                        animateLayout(140);
                        kindFilter.set(capsule().key);
                      }}
                    >
                      <Text
                        class={`text-xs ${
                          active() ? "font-medium text-foreground" : "text-ink-secondary"
                        }`}
                      >
                        {capsule().label}
                      </Text>
                    </Button>
                  );
                }}
              </Each>
            </View>
          </View>
        </If>

        {/* Unified Universal-Nesting Tree + Collapsible Favorites Header */}
        <View class="flex-1 overflow-hidden">
          <If
            when={!loading() || visibleNodes().length > 0}
            else={
              <View class="px-3 py-2 gap-1.5">
                <View style={G2} class="h-8 rounded-md bg-tint-group" />
                <View style={G2} class="h-8 rounded-md bg-tint-group" />
                <View style={G2} class="h-8 rounded-md bg-tint-group" />
              </View>
            }
          >
            <Tree
              class="flex-1"
              listClass="px-2 pb-3 gap-0.5"
              itemClass="group rounded-md bg-transparent hover:bg-tint-field selected:bg-tint-strong"
              itemStyle={G2}
              items={treeItems()}
              selected={selectedNodeId()}
              expanded={expandedIds()}
              reveal={true}
              accessibilityLabel={t("workspace.treeA11y")}
              testID="workspace-tree"
              header={
                <If when={pinnedNodes().length > 0}>
                  <View class="pt-0.5 pb-2 gap-0.5" testID="workspace-favorites-section">
                    <Button
                      testID="workspace-favorites-toggle"
                      accessibilityLabel={t("workspace.favoritesToggleA11y")}
                      expanded={favoritesExpanded()}
                      style={MOTION.hover}
                      class="w-full flex-row items-center gap-1 rounded-sm px-2 py-1 hover:bg-tint-field focus-visible:outline-2 focus-visible:outline-ring"
                      onPress={() => {
                        animateLayout(140);
                        favoritesExpanded.update((v) => !v);
                      }}
                    >
                      <ToneIcon
                        name="chevron-right"
                        size={11}
                        style={MOTION.chevron}
                        class={`tint-ink-tertiary ${favoritesExpanded() ? "rotate-90" : ""}`}
                      />
                      <Text class="text-xs font-medium text-ink-tertiary">
                        {t("workspace.favorites")}
                      </Text>
                    </Button>

                    <If when={favoritesExpanded()}>
                      <View class="gap-0.5">
                        <Each of={pinnedNodes()} key={(n) => n.id}>
                          {(favNode) => {
                            const menuKey = () => `fav:${favNode().id}`;
                            const isSelected = () => selectedNodeId() === favNode().id;
                            const moveState = () => getSiblingMoveState(nodes(), favNode().id);
                            return (
                              <WorkspaceContextMenu
                                node={favNode()}
                                open={openContextMenuKey() === menuKey()}
                                kbEnabled={workspaceEnabled()}
                                tablesEnabled={tablesEnabled()}
                                canMoveUp={moveState().canMoveUp}
                                canMoveDown={moveState().canMoveDown}
                                onOpenChange={(isOpen) => {
                                  if (isOpen) {
                                    openContextMenuKey.set(menuKey());
                                  } else if (openContextMenuKey() === menuKey()) {
                                    openContextMenuKey.set(null);
                                  }
                                }}
                                onTogglePin={(n) => void handleTogglePin(n)}
                                onCreateSubpage={(n) => void handleQuickCreatePage(n.id)}
                                onCreateSubtable={(n) => handleOpenCreateTable(n.id)}
                                onUploadSubfile={(n) => void handleTriggerUploadFile(n.id)}
                                onCopyLink={(n) => void handleCopyNodeLink(n)}
                                onDuplicate={(n) => void handleDuplicateNode(n)}
                                onRename={(n) => handleOpenRename(n)}
                                onMoveTo={(n) => handleOpenMove(n)}
                                onMoveUp={(n) => void handleReorderSibling(n, "up")}
                                onMoveDown={(n) => void handleReorderSibling(n, "down")}
                                onDelete={(n) => handleDeleteNode(n)}
                                onRunAiPipeline={(n) => handleRunAiPipeline(n)}
                                onOpenInMemory={() => navigate("memory")}
                                trigger={
                                  <Button
                                    testID={`workspace-favorite-${favNode().id}`}
                                    selected={isSelected()}
                                    style={MOTION.hover}
                                    class={`w-full flex-row items-center gap-2 rounded-md px-2.5 py-1.5 focus-visible:outline-2 focus-visible:outline-ring ${
                                      isSelected() ? "bg-tint-strong" : "hover:bg-tint-field"
                                    }`}
                                    onPress={() => selectWorkspaceNode(favNode())}
                                  >
                                    <WorkspaceNodeIcon
                                      node={favNode()}
                                      selected={isSelected()}
                                      size={14}
                                    />
                                    <Text
                                      class={`text-sm truncate flex-1 ${
                                        isSelected()
                                          ? "font-medium text-foreground"
                                          : "text-foreground"
                                      }`}
                                    >
                                      {favNode().title_cache || t("pages.untitled")}
                                    </Text>
                                  </Button>
                                }
                              />
                            );
                          }}
                        </Each>
                      </View>
                    </If>

                    <View class="px-2 pt-2 pb-0.5">
                      <Text class="text-xs font-medium text-ink-tertiary">
                        {t("workspace.allItems")}
                      </Text>
                    </View>
                  </View>
                </If>
              }
              renderItem={(entry: TreeEntry) => {
                if (isWorkspaceEmptyPlaceholderId(entry.id)) {
                  const parentId = entry.id.slice(WORKSPACE_EMPTY_CHILD_PREFIX.length);
                  return (
                    <View
                      class="h-[26px] flex-row items-center pr-2 flex-1 min-w-0"
                      style={{ paddingLeft: 24 + entry.depth * 16 }}
                      testID={`workspace-empty-child-${parentId}`}
                    >
                      <Text class="text-xs text-ink-tertiary truncate">{entry.label}</Text>
                    </View>
                  );
                }

                const currentNode = () => nodeById().get(entry.id);
                const menuKey = `tree:${entry.id}`;
                const isSelected = () => selectedNodeId() === entry.id;
                const isExpanded = () => expandedIds().includes(entry.id);
                const hasChildren = () => parentIdsWithChildren().has(entry.id);
                const isCtxOpen = () => openContextMenuKey() === menuKey;
                const isMoreOpen = () => openMorePopoverNodeId() === entry.id;
                const isAddOpen = () => openRowCreatePopoverNodeId() === entry.id;
                const anyRowMenuOpen = () => isCtxOpen() || isMoreOpen() || isAddOpen();
                const moveState = () => getSiblingMoveState(nodes(), entry.id);
                const isDragged = () => draggingNodeId() === entry.id;
                const activeDrop = () =>
                  dropTarget()?.targetId === entry.id ? dropTarget()?.position ?? null : null;

                return (
                  <If when={Boolean(currentNode())}>
                    <WorkspaceContextMenu
                      node={currentNode() as WorkspaceNode}
                      open={isCtxOpen()}
                      kbEnabled={workspaceEnabled()}
                      tablesEnabled={tablesEnabled()}
                      canMoveUp={moveState().canMoveUp}
                      canMoveDown={moveState().canMoveDown}
                      onOpenChange={(isOpen) => {
                        if (isOpen) {
                          openMorePopoverNodeId.set(null);
                          openRowCreatePopoverNodeId.set(null);
                          openContextMenuKey.set(menuKey);
                        } else if (openContextMenuKey() === menuKey) {
                          openContextMenuKey.set(null);
                        }
                      }}
                      onTogglePin={(n) => void handleTogglePin(n)}
                      onCreateSubpage={(n) => void handleQuickCreatePage(n.id)}
                      onCreateSubtable={(n) => handleOpenCreateTable(n.id)}
                      onUploadSubfile={(n) => void handleTriggerUploadFile(n.id)}
                      onCopyLink={(n) => void handleCopyNodeLink(n)}
                      onDuplicate={(n) => void handleDuplicateNode(n)}
                      onRename={(n) => handleOpenRename(n)}
                      onMoveTo={(n) => handleOpenMove(n)}
                      onMoveUp={(n) => void handleReorderSibling(n, "up")}
                      onMoveDown={(n) => void handleReorderSibling(n, "down")}
                      onDelete={(n) => handleDeleteNode(n)}
                      onRunAiPipeline={(n) => handleRunAiPipeline(n)}
                      onOpenInMemory={() => navigate("memory")}
                      trigger={
                        <View
                          class={`relative h-[30px] flex-row items-center gap-0.5 pr-1.5 flex-1 min-w-0 rounded-md ${
                            isDragged() ? "opacity-50" : ""
                          } ${
                            activeDrop() === "inside"
                              ? "outline-2 outline-cobalt bg-cobalt/10"
                              : ""
                          }`}
                          style={{ paddingLeft: 4 + entry.depth * 16 }}
                          testID={`workspace-node-row-${entry.id}`}
                          onMouseMove={(e) => {
                            const rowNode = currentNode();
                            if (e.pressedButton === "left") {
                              if (dragCandidateId === null && !draggingNodeId()) {
                                if (isVirtualMemoryNode(rowNode)) return;
                                dragCandidateId = entry.id;
                                dragOriginY = e.pagePosition.y;
                                return;
                              }
                              if (
                                !draggingNodeId() &&
                                dragCandidateId &&
                                Math.abs(e.pagePosition.y - dragOriginY) >= 5
                              ) {
                                openContextMenuKey.set(null);
                                openMorePopoverNodeId.set(null);
                                openRowCreatePopoverNodeId.set(null);
                                draggingNodeId.set(dragCandidateId);
                              }
                              const activeDrag = draggingNodeId();
                              if (activeDrag) {
                                if (activeDrag === entry.id || isVirtualMemoryNode(rowNode)) {
                                  dropTarget.set(null);
                                  return;
                                }
                                const y = e.position.y;
                                const canNest =
                                  !isVirtualMemoryNode(rowNode) && rowNode?.node_kind !== "file";
                                let zone: TreeDropPosition;
                                if (y < 8) {
                                  zone = "before";
                                } else if (y > 22) {
                                  zone = "after";
                                } else if (canNest) {
                                  zone = "inside";
                                } else {
                                  zone = y < 15 ? "before" : "after";
                                }
                                const valid = isValidTreeDrop(activeDrag, entry.id, zone);
                                dropTarget.set(valid ? { targetId: entry.id, position: zone } : null);
                              }
                            } else if (draggingNodeId() || dragCandidateId) {
                              finishTreeDrop();
                            }
                          }}
                          onMouseUp={() => {
                            if (draggingNodeId()) {
                              finishTreeDrop();
                            } else {
                              dragCandidateId = null;
                            }
                          }}
                        >
                          {/* W11 Drop insertion indicators */}
                          <If when={activeDrop() === "before"}>
                            <View
                              testID={`workspace-drop-line-before-${entry.id}`}
                              class="absolute left-2 right-2 top-0 h-[2px] rounded-full bg-cobalt"
                            />
                          </If>
                          <If when={activeDrop() === "after"}>
                            <View
                              testID={`workspace-drop-line-after-${entry.id}`}
                              class="absolute left-2 right-2 bottom-0 h-[2px] rounded-full bg-cobalt"
                            />
                          </If>

                          {/* W3: Hide expand chevron on unhovered leaf nodes without children */}
                          <If
                            when={entry.folder}
                            else={<View class="w-4 h-4 shrink-0" />}
                          >
                            <Button
                              testID={`workspace-expand-${entry.id}`}
                              accessibilityLabel={t("workspace.expandNodeA11y", {
                                title: currentNode()?.title_cache || entry.label,
                              })}
                              expanded={isExpanded()}
                              style={MOTION.press}
                              class={`w-4 h-4 rounded-xs items-center justify-center shrink-0 hover:bg-tint-strong/60 active:scale-[0.94] focus-visible:outline-2 focus-visible:outline-ring ${
                                hasChildren() || isExpanded()
                                  ? "opacity-100"
                                  : "opacity-0 group-hover:opacity-100"
                              }`}
                              onPress={() => toggleNodeExpanded(entry.id)}
                            >
                              <ToneIcon
                                name="chevron-right"
                                size={11}
                                style={MOTION.chevron}
                                class={`tint-ink-tertiary ${isExpanded() ? "rotate-90" : ""}`}
                              />
                            </Button>
                          </If>

                          <Button
                            testID={`workspace-node-${entry.id}`}
                            class="flex-1 flex-row items-center gap-1.5 min-w-0 h-full pr-1 focus-visible:outline-2 focus-visible:outline-ring"
                            onPress={() => {
                              const target = currentNode();
                              if (target) handleNodeRowPress(target);
                            }}
                          >
                            <WorkspaceNodeIcon
                              node={currentNode() as WorkspaceNode}
                              selected={isSelected()}
                              size={14}
                            />
                            <Text
                              class={`text-sm truncate flex-1 ${
                                isSelected() ? "font-medium text-foreground" : "text-foreground"
                              }`}
                            >
                              {currentNode()?.title_cache || entry.label}
                            </Text>
                          </Button>

                          {/* Hover micro-actions: independent `+` CreateNodeMenu Popover & `...` WorkspaceNodeMenuContent Popover */}
                          <View
                            class={`flex-row items-center gap-0.5 shrink-0 ${
                              anyRowMenuOpen() ? "opacity-100" : "opacity-0 group-hover:opacity-100"
                            }`}
                          >
                            <If
                              when={
                                (workspaceEnabled() || tablesEnabled()) &&
                                currentNode()?.node_kind !== "file" &&
                                !isVirtualMemoryNode(currentNode())
                              }
                            >
                              <Popover
                                open={isAddOpen()}
                                placement="bottom"
                                align="end"
                                offset={6}
                                popupStyle={popoverSlideBottom().style}
                                popupStartingClass={popoverSlideBottom().startingClass}
                                popupEndingClass={popoverSlideBottom().endingClass}
                                popupClass="w-[248px] rounded-lg bg-panel border border-outline shadow-tone-m p-1.5"
                                onOpenChange={({ open }) => {
                                  if (open) {
                                    openContextMenuKey.set(null);
                                    openMorePopoverNodeId.set(null);
                                    openRowCreatePopoverNodeId.set(entry.id);
                                  } else if (openRowCreatePopoverNodeId() === entry.id) {
                                    openRowCreatePopoverNodeId.set(null);
                                  }
                                }}
                                trigger={
                                  <Button
                                    testID={`workspace-node-add-${entry.id}`}
                                    accessibilityLabel={t("workspace.addSubpageA11y", {
                                      title: currentNode()?.title_cache || entry.label,
                                    })}
                                    tooltip={<ToneTooltip label={t("workspace.newMenu")} />}
                                    hasPopup={true}
                                    expanded={isAddOpen()}
                                    style={resolveMotionStyle(MOTION.press)}
                                    class="w-5 h-5 rounded-xs items-center justify-center hover:bg-tint-strong/70 active:scale-[0.94] focus-visible:outline-2 focus-visible:outline-ring"
                                  >
                                    <ToneIcon name="plus" size={12} class="tint-ink-secondary" />
                                  </Button>
                                }
                              >
                                <CreateNodeMenu
                                  parentTitle={currentNode()?.title_cache || entry.label}
                                  kbEnabled={workspaceEnabled()}
                                  tablesEnabled={tablesEnabled()}
                                  filesEnabled={workspaceEnabled()}
                                  extraOptions={buildExtraCreateOptions(entry.id)}
                                  onCreatePage={() => void handleQuickCreatePage(entry.id)}
                                  onCreateTable={() => handleOpenCreateTable(entry.id)}
                                  onUploadFile={() => void handleTriggerUploadFile(entry.id)}
                                  onClose={() => openRowCreatePopoverNodeId.set(null)}
                                />
                              </Popover>
                            </If>

                            <Popover
                              open={isMoreOpen()}
                              placement="bottom"
                              align="end"
                              offset={6}
                              popupStyle={popoverSlideBottom().style}
                              popupStartingClass={popoverSlideBottom().startingClass}
                              popupEndingClass={popoverSlideBottom().endingClass}
                              popupClass="w-[236px] rounded-lg bg-panel border border-outline shadow-tone-m p-1.5"
                              onOpenChange={({ open }) => {
                                if (open) {
                                  openContextMenuKey.set(null);
                                  openRowCreatePopoverNodeId.set(null);
                                  openMorePopoverNodeId.set(entry.id);
                                } else if (openMorePopoverNodeId() === entry.id) {
                                  openMorePopoverNodeId.set(null);
                                }
                              }}
                              trigger={
                                <Button
                                  testID={`workspace-node-more-${entry.id}`}
                                  accessibilityLabel={t("workspace.nodeMoreA11y", {
                                    title: currentNode()?.title_cache || entry.label,
                                  })}
                                  tooltip={<ToneTooltip label={t("workspace.nodeActions")} />}
                                  hasPopup={true}
                                  expanded={isMoreOpen()}
                                  style={resolveMotionStyle(MOTION.press)}
                                  class="w-5 h-5 rounded-xs items-center justify-center hover:bg-tint-strong/70 active:scale-[0.94] focus-visible:outline-2 focus-visible:outline-ring"
                                >
                                  <ToneIcon
                                    name="more-horizontal"
                                    size={12}
                                    class="tint-ink-secondary"
                                  />
                                </Button>
                              }
                            >
                              <WorkspaceNodeMenuContent
                                node={currentNode() as WorkspaceNode}
                                kbEnabled={workspaceEnabled()}
                                tablesEnabled={tablesEnabled()}
                                canMoveUp={moveState().canMoveUp}
                                canMoveDown={moveState().canMoveDown}
                                onClose={() => openMorePopoverNodeId.set(null)}
                                onTogglePin={(n) => void handleTogglePin(n)}
                                onCreateSubpage={(n) => void handleQuickCreatePage(n.id)}
                                onCreateSubtable={(n) => handleOpenCreateTable(n.id)}
                                onUploadSubfile={(n) => void handleTriggerUploadFile(n.id)}
                                onCopyLink={(n) => void handleCopyNodeLink(n)}
                                onDuplicate={(n) => void handleDuplicateNode(n)}
                                onRename={(n) => handleOpenRename(n)}
                                onMoveTo={(n) => handleOpenMove(n)}
                                onMoveUp={(n) => void handleReorderSibling(n, "up")}
                                onMoveDown={(n) => void handleReorderSibling(n, "down")}
                                onDelete={(n) => handleDeleteNode(n)}
                                onRunAiPipeline={(n) => handleRunAiPipeline(n)}
                                onOpenInMemory={() => navigate("memory")}
                              />
                            </Popover>
                          </View>
                        </View>
                      }
                    />
                  </If>
                );
              }}
              onSelectedChange={({ selected }) => {
                if (isWorkspaceEmptyPlaceholderId(selected)) return;
                const target = nodeById().get(selected);
                if (!target) return;
                if (isFolderLikeWorkspaceNode(target)) {
                  selectedNodeId.set(target.id);
                } else {
                  selectWorkspaceNode(target);
                }
              }}
              onAction={({ id }) => {
                if (isWorkspaceEmptyPlaceholderId(id)) return;
                const target = nodeById().get(id);
                if (target) selectWorkspaceNode(target);
              }}
              onExpandedChange={({ expanded }) => expandedIds.set(expanded)}
              empty={
                <View class="px-4 py-8 items-center">
                  <Text class="text-xs text-ink-tertiary">{t("workspace.emptyTree")}</Text>
                </View>
              }
            />
          </If>
        </View>

        {/* W12 Compact Trash Footer Entry */}
        <View class="px-2 py-1.5 border-t border-border shrink-0">
          <Button
            testID="workspace-trash-btn"
            accessibilityLabel={isEn() ? "Open Trash" : "打开回收站"}
            style={resolveMotionStyle(MOTION.hover)}
            class="w-full h-8 px-2.5 rounded-md flex-row items-center gap-2 hover:bg-tint-field active:bg-tint-strong focus-visible:outline-2 focus-visible:outline-ring"
            onPress={() => handleOpenTrash()}
          >
            <ToneIcon name="trash-2" size={14} class="tint-ink-tertiary shrink-0" />
            <Text class="text-xs font-medium text-ink-secondary flex-1 truncate">
              {isEn() ? "Trash" : "回收站"}
            </Text>
            <If when={trashItems().length > 0}>
              <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
                {String(trashItems().length)}
              </Text>
            </If>
          </Button>
        </View>
        </ResizablePanel>

        {/* Right Main Canvas: seamlessly renders Page / Table / File canvas by selected node kind */}
        <ResizablePanel
          minSize={WORKSPACE_MAIN_MIN_WIDTH}
          class="flex-1 flex-col overflow-hidden bg-background"
          testID="workspace-canvas"
        >
        <View class="flex-1 flex-col min-w-[360px] overflow-hidden">
        <If when={activeCanvasKind() === "page"}>
          <View
            class="flex-1 overflow-hidden"
            testID={`workspace-page-canvas-${selectedPageTargetId() ?? "default"}`}
          >
            <PageEditorCanvas
              hideSidebar={true}
              pageId={selectedPageTargetId()}
              nodeMeta={selectedPageChromeMeta()}
              externalBreadcrumbs={canvasMetaBridge().breadcrumbs}
              onExternalBreadcrumbPress={canvasMetaBridge().onSelectBreadcrumb}
              canNavigateBack={canGoBackNav(navHistory())}
              canNavigateForward={canGoForwardNav(navHistory())}
              onNavigateBack={handleNavBack}
              onNavigateForward={handleNavForward}
              onUpdateNodeMeta={(patch) => {
                const sel = selectedNode();
                if (sel) void handleUpdateNodeMeta(sel.id, patch);
              }}
              onConvertPageToTable={(pageId) => handleConvertPageToTable(pageId)}
              onUploadFile={() => {
                const sel = selectedNode();
                return handleTriggerUploadFile(sel?.parent_id ?? null);
              }}
              onDuplicatePage={canvasMetaBridge().onDuplicate}
              onDeletePage={canvasMetaBridge().onDelete}
              onSelectPageId={(pageId) => {
                const matched = nodes().find(
                  (n) => n.node_kind === "page" && extractTargetIdFromNode(n) === pageId,
                );
                if (matched) selectedNodeId.set(matched.id);
                navigate("workspace", {
                  workspaceKind: "page",
                  pageId,
                  ...(matched ? { nodeId: matched.id } : {}),
                });
              }}
              onOpenEmbedUri={(uri) => {
                const parsed = parseTargetUri(uri);
                if (parsed.kind === "table" || parsed.kind === "tables") {
                  navigate("workspace", {
                    workspaceKind: "table",
                    ...(parsed.targetId ? { tableId: parsed.targetId } : {}),
                  });
                } else if (parsed.kind === "file" || parsed.kind === "files") {
                  navigate("workspace", {
                    workspaceKind: "file",
                    ...(parsed.targetId ? { fileId: parsed.targetId } : {}),
                  });
                } else if (
                  parsed.kind === "page" ||
                  parsed.kind === "kb" ||
                  parsed.kind === "document"
                ) {
                  navigate("workspace", {
                    workspaceKind: "page",
                    ...(parsed.targetId ? { pageId: parsed.targetId } : {}),
                  });
                } else {
                  openDeepLink(uri);
                }
              }}
            />
          </View>
        </If>

        <If when={activeCanvasKind() === "table"}>
          <TableCanvas
            hideSidebar={true}
            tableId={selectedTableTargetId()}
            nodeMeta={selectedTableChromeMeta()}
            externalBreadcrumbs={canvasMetaBridge().breadcrumbs}
            onExternalBreadcrumbPress={canvasMetaBridge().onSelectBreadcrumb}
            canNavigateBack={canGoBackNav(navHistory())}
            canNavigateForward={canGoForwardNav(navHistory())}
            onNavigateBack={handleNavBack}
            onNavigateForward={handleNavForward}
            onUpdateNodeMeta={(patch) => {
              const sel = selectedNode();
              if (sel) void handleUpdateNodeMeta(sel.id, patch);
            }}
            onDuplicateTable={canvasMetaBridge().onDuplicate}
            onDeleteTable={canvasMetaBridge().onDelete}
            onSelectTableId={(tableId) => {
              const matched = nodes().find(
                (n) => n.node_kind === "table" && extractTargetIdFromNode(n) === tableId,
              );
              if (matched) selectedNodeId.set(matched.id);
            }}
          />
        </If>

        <If when={activeCanvasKind() === "file"}>
          <View class="flex-1 overflow-hidden" testID="workspace-file-canvas">
            <FilesView
              hideSidebar={true}
              fileId={selectedFileTargetId()}
              onSelectFile={(fileId) => {
                const matched = nodes().find(
                  (n) => n.node_kind === "file" && extractTargetIdFromNode(n) === fileId,
                );
                if (matched) selectedNodeId.set(matched.id);
              }}
            />
          </View>
        </If>

        <If
          when={
            activeCanvasKind() === "memory_projection" &&
            isVirtualMemoryFileNode(selectedNode())
          }
        >
          <View
            class="flex-1 overflow-hidden"
            testID={`workspace-memory-canvas-${selectedNode()?.id ?? "default"}`}
          >
            <WorkspaceMemoryPreview
              spaceId={activeSpaceId()}
              node={selectedNode() as WorkspaceNode}
              breadcrumbs={canvasMetaBridge().breadcrumbs}
              canNavigateBack={canGoBackNav(navHistory())}
              canNavigateForward={canGoForwardNav(navHistory())}
              onNavigateBack={handleNavBack}
              onNavigateForward={handleNavForward}
              onSelectBreadcrumb={canvasMetaBridge().onSelectBreadcrumb}
              onOpenInMemory={() => navigate("memory")}
            />
          </View>
        </If>

        <If when={activeCanvasKind() === "empty"}>
          <View class="flex-1 items-center justify-center p-8" testID="workspace-empty-canvas">
            <ToneEmpty
              title={t("workspace.emptyCanvas")}
              actionLabel={t("workspace.newPage")}
              onAction={() => void handleQuickCreatePage()}
            />
          </View>
        </If>
        </View>
        </ResizablePanel>
      </ResizablePanelGroup>

      {/* Move Node Dialog (`⌘⇧P`) */}
      <MoveNodeDialog
        open={moveTarget() !== null}
        node={moveTarget()}
        nodes={nodes()}
        disabledPlugins={disabledPlugins()}
        busy={movingNode()}
        onClose={() => moveTarget.set(null)}
        onConfirm={(parentId) => void handleConfirmMove(parentId)}
      />

      {/* W12 Workspace Trash Drawer */}
      <WorkspaceTrashDrawer
        open={trashOpen()}
        items={trashItems()}
        loading={trashLoading()}
        busyNodeId={trashBusyNodeId()}
        error={trashError()}
        onClose={() => trashOpen.set(false)}
        onRefresh={() => void loadTrashNodes()}
        onRestore={(item) => handleRestoreTrashNode(item)}
        onPermanentDelete={(item) => handlePermanentDeleteTrashNode(item)}
      />

      {/* Extracted Rename / Create Table / Fallback Upload Path dialogs */}
      <WorkspaceNodeDialogs
        renameOpen={renameTarget() !== null}
        renameValue={renameValue()}
        renameError={renameError()}
        renamingNode={renamingNode()}
        onRenameChange={(v) => {
          renameValue.set(v);
          if (renameError()) renameError.set(null);
        }}
        onRenameClose={() => renameTarget.set(null)}
        onRenameConfirm={() => void handleConfirmRename()}
        createTableOpen={createTableOpen()}
        createTableName={createTableName()}
        createTablePreset={createTablePreset()}
        createTableError={createTableError()}
        creatingTable={creatingTable()}
        onCreateTableNameChange={(v) => {
          createTableName.set(v);
          if (createTableError()) createTableError.set(null);
        }}
        onCreateTablePresetChange={(preset) => createTablePreset.set(preset)}
        onCreateTableClose={() => {
          createTableOpen.set(false);
          pendingCreateParentId.set(undefined);
        }}
        onCreateTableConfirm={() => void handleConfirmCreateTable()}
        uploadDialogOpen={uploadDialogOpen()}
        uploadFilePath={uploadFilePath()}
        uploadFileError={uploadFileError()}
        uploadingFile={uploadingFile()}
        onUploadFilePathChange={(v) => {
          uploadFilePath.set(v);
          if (uploadFileError()) uploadFileError.set(null);
        }}
        onUploadDialogClose={() => {
          uploadDialogOpen.set(false);
          pendingCreateParentId.set(undefined);
        }}
        onUploadDialogConfirm={() => void handleConfirmUploadFilePath()}
      />
    </View>
  );
}

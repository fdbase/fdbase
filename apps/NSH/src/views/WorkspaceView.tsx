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
import { cleanup, Clipboard, computed, effect, type JSX, keymap, signal, Text, View } from "nsh";
import { Button, Popover, Tree, type TreeEntry, type TreeItem } from "nsh/base";
import { FileDialog } from "nsh/desktop";
import { ApiError, apiClient } from "../lib/api";
import { t } from "../lib/i18n";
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
  UpdateWorkspaceNodePayload,
  WorkspaceFilterKind,
  WorkspaceNode,
} from "../lib/types";
import {
  animateLayout,
  G2,
  MOTION,
  ToneButton,
  ToneDialog,
  ToneEmpty,
  ToneIcon,
  ToneInput,
  ToneTooltip,
} from "../ui";
import { FilesView } from "./FilesView";
import { PageEditorCanvas } from "./PagesView";
import { TableCanvas } from "./TablesView";
import { MoveNodeDialog } from "./workspace/MoveNodeDialog";
import type { PageChromeMeta } from "./workspace/chrome/WorkspacePageChrome";
import { WorkspaceContextMenu, WorkspaceNodeIcon } from "./workspace/WorkspaceContextMenu";
import {
  buildWorkspaceBreadcrumbs,
  buildWorkspaceTreeItems,
  computeSiblingReorderItems,
  extractTargetIdFromNode,
  filterWorkspaceNodes,
  getSiblingMoveState,
  getTableStarterPresets,
  isDescendantOrSelf,
  isWorkspaceEmptyPlaceholderId,
  parseTargetUri,
  synthesizeWorkspaceNodesFromFallback,
  type TableStarterPreset,
  WORKSPACE_EMPTY_CHILD_PREFIX,
  type WorkspaceBreadcrumbItem,
} from "./workspace/workspaceData";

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

  // Active context menu key (`"tree:<nodeId>"` or `"fav:<nodeId>"`), shared by right-click & `...`
  const openContextMenuKey = signal<string | null>(null);

  // Optional parent node override when creating child Table / uploading child File from context menu
  const pendingCreateParentId = signal<string | null | undefined>(undefined);

  // Search toggle & independent controlled signals (#7538)
  const searchOpen = signal<boolean>(false);
  const searchRaw = signal<string>("");
  const searchCommitted = signal<string>("");

  // Aggregated `+ New` menu popover
  const createMenuOpen = signal<boolean>(false);

  // Create Folder dialog
  const createFolderOpen = signal<boolean>(false);
  const createFolderName = signal<string>("");
  const createFolderError = signal<string | null>(null);
  const creatingFolder = signal<boolean>(false);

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

  const pendingDeleteTimers = new Map<string, ReturnType<typeof setTimeout>>();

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
  const kbEnabled = computed<boolean>(() => isPluginEnabled("core.kb"));

  const disabledPlugins = computed<ReadonlySet<string>>(() => {
    const set = new Set<string>();
    if (!tablesEnabled()) set.add("core.tables");
    if (!kbEnabled()) set.add("core.kb");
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
    createFolderOpen() ||
    createTableOpen() ||
    uploadDialogOpen() ||
    renameTarget() !== null ||
    moveTarget() !== null;

  const activeCanvasKind = computed<"page" | "table" | "file" | "empty">(() => {
    const sel = selectedNode();
    if (sel && sel.node_kind !== "folder") {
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
    return visibleNodes().some((n) => n.node_kind !== "folder") ? "page" : "empty";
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

  const ensureExpanded = (nodeId: string | null | undefined) => {
    if (!nodeId) return;
    expandedIds.update((ids) => (ids.includes(nodeId) ? ids : [...ids, nodeId]));
  };

  const toggleNodeExpanded = (nodeId: string) => {
    expandedIds.update((ids) =>
      ids.includes(nodeId) ? ids.filter((id) => id !== nodeId) : [...ids, nodeId],
    );
  };

  const selectWorkspaceNode = (node: WorkspaceNode, syncRoute = true) => {
    selectedNodeId.set(node.id);
    if (node.node_kind === "folder") {
      ensureExpanded(node.id);
      return;
    }
    if (!syncRoute) return;
    const targetId = extractTargetIdFromNode(node);
    if (node.node_kind === "table") {
      navigate("workspace", { workspaceKind: "table", tableId: targetId, nodeId: node.id });
    } else if (node.node_kind === "file") {
      navigate("workspace", { workspaceKind: "file", fileId: targetId, nodeId: node.id });
    } else {
      navigate("workspace", { workspaceKind: "page", pageId: targetId, nodeId: node.id });
    }
  };

  const handleNodeRowPress = (node: WorkspaceNode) => {
    if (node.node_kind === "folder") {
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
    if (!match) {
      match = usable.find((n) => n.node_kind !== "folder") ?? usable[0];
    }

    if (match) {
      selectedNodeId.set(match.id);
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
    let fellBack = false;
    try {
      const res = await apiClient.listWorkspaceNodes(spaceId);
      resolved = (res.nodes ?? []).filter((n) => !n.archived_at);
    } catch {
      resolved = [];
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
    void Promise.resolve().then(() => loadWorkspaceTree(spaceId));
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
    if (!sel) return null;
    if (sel.node_kind === "folder") return sel.id;
    return sel.parent_id ?? null;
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
    if (!existing) return;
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
      if (updated && updated.id) {
        nodes.update((list) => list.map((n) => (n.id === nodeId ? { ...n, ...updated } : n)));
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        // Older server without workspace_nodes persistence: keep optimistic UI state
        return;
      }
      nodes.update((list) => list.map((n) => (n.id === nodeId ? previousSnapshot : n)));
      pushToast({
        title: err instanceof Error ? err.message : t("common.saveFailed"),
        severity: "danger",
      });
    }
  };

  const handleTogglePin = async (node: WorkspaceNode) => {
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
    const parentNodeId =
      explicitParentNodeId !== undefined ? explicitParentNodeId : activeParentWorkspaceNodeId();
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
        provider_plugin: "core.kb",
        node_kind: "page",
        target_uri: `fdb://${spaceId}/page/${created.id}`,
        title_cache: created.title,
        icon: null,
        is_pinned: false,
        updated_at: created.updated_at,
      };
      let registered = fallbackNode;
      if (!usingFallback()) {
        try {
          registered = await apiClient.createWorkspaceNode(spaceId, {
            parent_id: parentNodeId,
            provider_plugin: "core.kb",
            node_kind: "page",
            target_uri: fallbackNode.target_uri,
            title_cache: created.title,
          });
        } catch {
          // keep local node if backend does not persist workspace_nodes
        }
      }
      animateLayout(160);
      nodes.update((list) => [...list, registered]);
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
      let registered = fallbackNode;
      if (!usingFallback()) {
        try {
          registered = await apiClient.createWorkspaceNode(spaceId, {
            parent_id: parentNodeId,
            provider_plugin: "core.tables",
            node_kind: "table",
            target_uri: fallbackNode.target_uri,
            title_cache: created.name,
          });
        } catch {
          // keep fallback node
        }
      }
      animateLayout(160);
      nodes.update((list) => [...list, registered]);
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

  const handleConfirmCreateFolder = async () => {
    const name = createFolderName().trim();
    if (!name) {
      createFolderError.set(t("pages.enterFolderName"));
      return;
    }
    creatingFolder.set(true);
    createFolderError.set(null);
    const spaceId = activeSpaceId();
    const parentNodeId = activeParentWorkspaceNodeId();
    const parentFolderId = resolveKbFolderIdForParent(parentNodeId);
    try {
      const created = await apiClient.createKbFolder(spaceId, name, parentFolderId);
      const fallbackNode: WorkspaceNode = {
        id: `kb:${created.id}`,
        space_id: spaceId,
        parent_id: parentNodeId,
        position: Date.now(),
        provider_plugin: "core.kb",
        node_kind: "folder",
        target_uri: `fdb://${spaceId}/folder/${created.id}`,
        title_cache: created.title,
        icon: "folder",
        is_pinned: false,
        updated_at: created.updated_at,
      };
      let registered = fallbackNode;
      if (!usingFallback()) {
        try {
          registered = await apiClient.createWorkspaceNode(spaceId, {
            parent_id: parentNodeId,
            provider_plugin: "core.kb",
            node_kind: "folder",
            target_uri: fallbackNode.target_uri,
            title_cache: created.title,
            icon: "folder",
          });
        } catch {
          // keep fallback node
        }
      }
      animateLayout(160);
      nodes.update((list) => [...list, registered]);
      if (parentNodeId) ensureExpanded(parentNodeId);
      createFolderOpen.set(false);
      createFolderName.set("");
    } catch (err) {
      createFolderError.set(err instanceof Error ? err.message : t("common.createFailed"));
    } finally {
      creatingFolder.set(false);
    }
  };

  const registerUploadedFileNode = async (
    uploaded: { id: string; title: string; updated_at: string },
    parentNodeId: string | null,
  ) => {
    const spaceId = activeSpaceId();
    const fallbackNode: WorkspaceNode = {
      id: `kb:${uploaded.id}`,
      space_id: spaceId,
      parent_id: parentNodeId,
      position: Date.now(),
      provider_plugin: "core.kb",
      node_kind: "file",
      target_uri: `fdb://${spaceId}/file/${uploaded.id}`,
      title_cache: uploaded.title,
      icon: "file-text",
      is_pinned: false,
      updated_at: uploaded.updated_at,
    };
    let registered = fallbackNode;
    if (!usingFallback()) {
      try {
        registered = await apiClient.createWorkspaceNode(spaceId, {
          parent_id: parentNodeId,
          provider_plugin: "core.kb",
          node_kind: "file",
          target_uri: fallbackNode.target_uri,
          title_cache: uploaded.title,
          icon: "file-text",
        });
      } catch {
        // keep local node
      }
    }
    animateLayout(160);
    nodes.update((list) => [...list, registered]);
    if (parentNodeId) ensureExpanded(parentNodeId);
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
            provider_plugin: "core.kb",
            node_kind: "page",
            target_uri: `fdb://${spaceId}/page/${created.id}`,
            title_cache: created.title,
            icon: node.icon ?? null,
            cover_url: node.cover_url ?? null,
            cover_position: node.cover_position,
            is_pinned: false,
            updated_at: created.updated_at,
          };
          duplicated = localCopy;
          if (!usingFallback()) {
            try {
              duplicated = await apiClient.createWorkspaceNode(spaceId, {
                parent_id: parentNodeId,
                position: node.position + 1,
                provider_plugin: "core.kb",
                node_kind: "page",
                target_uri: localCopy.target_uri,
                title_cache: created.title,
                icon: node.icon ?? null,
                cover_url: node.cover_url ?? null,
                cover_position: node.cover_position,
              });
            } catch {
              // keep local copy
            }
          }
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

  const handleDeleteNode = (node: WorkspaceNode) => {
    const snapshot: WorkspaceNode = { ...node };
    const prevIdx = nodes().findIndex((n) => n.id === node.id);
    animateLayout(160);
    nodes.update((list) => list.filter((n) => n.id !== node.id));
    if (selectedNodeId() === node.id) {
      const remaining = nodes();
      const nextSel = remaining.find((n) => n.node_kind !== "folder") ?? remaining[0] ?? null;
      selectedNodeId.set(nextSel ? nextSel.id : null);
    }

    const timer = setTimeout(() => {
      pendingDeleteTimers.delete(snapshot.id);
      if (!usingFallback()) {
        void apiClient.deleteWorkspaceNode(snapshot.id).catch(() => {});
      } else {
        const rawId = extractTargetIdFromNode(snapshot);
        if (snapshot.node_kind === "table") {
          void apiClient.deleteTable(rawId).catch(() => {});
        } else if (snapshot.node_kind === "folder") {
          void apiClient.deleteKbNode(rawId, "folder").catch(() => {});
        } else {
          void apiClient.deleteKbNode(rawId, "page").catch(() => {});
        }
      }
    }, 6200);
    pendingDeleteTimers.set(snapshot.id, timer);

    toastUndo(
      t("workspace.toast.deleted", { title: snapshot.title_cache || t("pages.untitled") }),
      () => {
        const pending = pendingDeleteTimers.get(snapshot.id);
        if (pending) {
          clearTimeout(pending);
          pendingDeleteTimers.delete(snapshot.id);
        }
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

  // Keyboard shortcuts (`Escape`, `⌘D`, `⌘⇧R`, `⌘⇧P`)
  const unbindEscape = keymap.bind(
    "escape",
    () => {
      if (openContextMenuKey()) {
        openContextMenuKey.set(null);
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

  const unbindDuplicate = keymap.bind(
    "mod+d",
    () => {
      if (hasOpenDialog()) return;
      const sel = selectedNode();
      if (sel) void handleDuplicateNode(sel);
    },
    { when: "notEditing" },
  );

  const unbindRename = keymap.bind(
    "mod+shift+r",
    () => {
      if (hasOpenDialog()) return;
      const sel = selectedNode();
      if (sel) handleOpenRename(sel);
    },
    { when: "notEditing" },
  );

  const unbindMove = keymap.bind(
    "mod+shift+p",
    () => {
      if (hasOpenDialog()) return;
      const sel = selectedNode();
      if (sel) handleOpenMove(sel);
    },
    { when: "notEditing" },
  );

  cleanup(() => {
    unbindEscape();
    unbindDuplicate();
    unbindRename();
    unbindMove();
    for (const timer of pendingDeleteTimers.values()) {
      clearTimeout(timer);
    }
    pendingDeleteTimers.clear();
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

  return (
    <View class="flex-1 flex-row bg-background overflow-hidden" testID="workspace-view">
      {/* Left 272px Unified Knowledge Workspace Tree */}
      <View class="w-[272px] bg-sidebar border-r border-border flex-col shrink-0">
        {/* Clean Notion-style top bar: title + search icon + `+` menu ONLY */}
        <View class="h-[54px] px-3.5 flex-row items-center justify-between gap-2">
          <Text class="text-base font-semibold text-foreground">{t("workspace.title")}</Text>

          <View class="flex-row items-center gap-1">
            <Button
              testID="workspace-search-toggle"
              accessibilityLabel={t("workspace.search")}
              tooltip={<ToneTooltip label={t("workspace.search")} />}
              style={MOTION.press}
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
              popupStyle={MOTION.popover}
              popupStartingClass="opacity-0 scale-[0.97] -translate-y-1"
              popupEndingClass="opacity-0 scale-[0.97] -translate-y-1"
              popupClass="w-[184px] rounded-[12px] bg-panel border border-outline shadow-tone-m p-1.5 gap-0.5"
              onOpenChange={({ open }) => createMenuOpen.set(open)}
              trigger={
                <Button
                  testID="workspace-create-menu-btn"
                  accessibilityLabel={t("workspace.newMenu")}
                  tooltip={<ToneTooltip label={t("workspace.newMenu")} shortcut="⌘N" />}
                  style={MOTION.press}
                  class="h-7 w-7 rounded-full items-center justify-center hover:bg-tint-field active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring"
                  onPress={() => createMenuOpen.update((v) => !v)}
                >
                  <ToneIcon name="plus" size={15} class="tint-foreground" />
                </Button>
              }
            >
              <If when={kbEnabled()}>
                <Button
                  testID="workspace-create-page"
                  style={MOTION.hover}
                  class="w-full flex-row items-center gap-2 rounded-[8px] px-2.5 py-1.5 hover:bg-tint-field"
                  onPress={() => void handleQuickCreatePage()}
                >
                  <ToneIcon name="book-open" size={14} class="tint-ink-secondary" />
                  <Text class="text-sm text-foreground">{t("workspace.newPage")}</Text>
                </Button>
              </If>
              <If when={tablesEnabled()}>
                <Button
                  testID="workspace-create-table"
                  style={MOTION.hover}
                  class="w-full flex-row items-center gap-2 rounded-[8px] px-2.5 py-1.5 hover:bg-tint-field"
                  onPress={() => handleOpenCreateTable(undefined)}
                >
                  <ToneIcon name="table-2" size={14} class="tint-ink-secondary" />
                  <Text class="text-sm text-foreground">{t("workspace.newTable")}</Text>
                </Button>
              </If>
              <If when={kbEnabled()}>
                <Button
                  testID="workspace-upload-file"
                  style={MOTION.hover}
                  class="w-full flex-row items-center gap-2 rounded-[8px] px-2.5 py-1.5 hover:bg-tint-field"
                  onPress={() => void handleTriggerUploadFile(undefined)}
                >
                  <ToneIcon name="file-text" size={14} class="tint-ink-secondary" />
                  <Text class="text-sm text-foreground">{t("workspace.uploadFile")}</Text>
                </Button>
                <View class="h-[1px] bg-border my-0.5" />
                <Button
                  testID="workspace-create-folder"
                  style={MOTION.hover}
                  class="w-full flex-row items-center gap-2 rounded-[8px] px-2.5 py-1.5 hover:bg-tint-field"
                  onPress={() => {
                    createMenuOpen.set(false);
                    createFolderName.set("");
                    createFolderError.set(null);
                    createFolderOpen.set(true);
                  }}
                >
                  <ToneIcon name="folder" size={14} class="tint-ink-secondary" />
                  <Text class="text-sm text-foreground">{t("workspace.newFolder")}</Text>
                </Button>
              </If>
            </Popover>
          </View>
        </View>

        {/* On-demand Search & Kind Filter (progressive disclosure: clean Notion/Feishu tree by default) */}
        <If when={searchOpen()}>
          <View class="px-3 pb-2 gap-1.5">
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
                <View style={G2} class="h-8 rounded-[8px] bg-tint-group" />
                <View style={G2} class="h-8 rounded-[8px] bg-tint-group" />
                <View style={G2} class="h-8 rounded-[8px] bg-tint-group" />
              </View>
            }
          >
            <Tree
              class="flex-1"
              listClass="px-2 pb-3 gap-0.5"
              itemClass="group rounded-[8px] bg-transparent hover:bg-tint-field selected:bg-tint-strong"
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
                      class="w-full flex-row items-center gap-1 rounded-[6px] px-2 py-1 hover:bg-tint-field focus-visible:outline-2 focus-visible:outline-ring"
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
                                kbEnabled={kbEnabled()}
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
                                trigger={
                                  <Button
                                    testID={`workspace-favorite-${favNode().id}`}
                                    selected={isSelected()}
                                    style={MOTION.hover}
                                    class={`w-full flex-row items-center gap-2 rounded-[8px] px-2.5 py-1.5 focus-visible:outline-2 focus-visible:outline-ring ${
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
                      class="flex-row items-center py-1 pr-2 flex-1 min-w-0"
                      style={{ paddingLeft: 20 + entry.depth * 14 }}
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
                const isMenuOpen = () => openContextMenuKey() === menuKey;
                const moveState = () => getSiblingMoveState(nodes(), entry.id);

                return (
                  <If when={Boolean(currentNode())}>
                    <WorkspaceContextMenu
                      node={currentNode() as WorkspaceNode}
                      open={isMenuOpen()}
                      kbEnabled={kbEnabled()}
                      tablesEnabled={tablesEnabled()}
                      canMoveUp={moveState().canMoveUp}
                      canMoveDown={moveState().canMoveDown}
                      onOpenChange={(isOpen) => {
                        if (isOpen) {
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
                      trigger={
                        <View
                          class="flex-row items-center gap-0.5 py-1 pr-1.5 flex-1 min-w-0"
                          style={{ paddingLeft: 4 + entry.depth * 14 }}
                          testID={`workspace-node-row-${entry.id}`}
                        >
                          <If
                            when={entry.folder}
                            else={<View class="w-5 h-5 shrink-0" />}
                          >
                            <Button
                              testID={`workspace-expand-${entry.id}`}
                              accessibilityLabel={t("workspace.expandNodeA11y", {
                                title: currentNode()?.title_cache || entry.label,
                              })}
                              expanded={isExpanded()}
                              style={MOTION.press}
                              class="w-5 h-5 rounded-[5px] items-center justify-center shrink-0 hover:bg-tint-strong/60 active:scale-[0.94] focus-visible:outline-2 focus-visible:outline-ring"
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
                            class="flex-1 flex-row items-center gap-1.5 min-w-0 py-0.5 pr-1 focus-visible:outline-2 focus-visible:outline-ring"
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

                          {/* Notion-style hover micro-actions: `+` subpage & `...` action menu */}
                          <View
                            class={`flex-row items-center gap-0.5 shrink-0 ${
                              isMenuOpen() ? "opacity-100" : "opacity-0 group-hover:opacity-100"
                            }`}
                          >
                            <If
                              when={
                                kbEnabled() && currentNode()?.node_kind !== "file"
                              }
                            >
                              <Button
                                testID={`workspace-node-add-${entry.id}`}
                                accessibilityLabel={t("workspace.addSubpageA11y", {
                                  title: currentNode()?.title_cache || entry.label,
                                })}
                                tooltip={<ToneTooltip label={t("workspace.newSubpage")} />}
                                style={MOTION.press}
                                class="w-5 h-5 rounded-[5px] items-center justify-center hover:bg-tint-strong/70 active:scale-[0.94] focus-visible:outline-2 focus-visible:outline-ring"
                                onPress={() => void handleQuickCreatePage(entry.id)}
                              >
                                <ToneIcon name="plus" size={12} class="tint-ink-secondary" />
                              </Button>
                            </If>

                            <Button
                              testID={`workspace-node-more-${entry.id}`}
                              accessibilityLabel={t("workspace.nodeMoreA11y", {
                                title: currentNode()?.title_cache || entry.label,
                              })}
                              tooltip={<ToneTooltip label={t("workspace.nodeActions")} />}
                              hasPopup={true}
                              expanded={isMenuOpen()}
                              style={MOTION.press}
                              class="w-5 h-5 rounded-[5px] items-center justify-center hover:bg-tint-strong/70 active:scale-[0.94] focus-visible:outline-2 focus-visible:outline-ring"
                              onPress={() =>
                                openContextMenuKey.update((curr) =>
                                  curr === menuKey ? null : menuKey,
                                )
                              }
                            >
                              <ToneIcon
                                name="more-horizontal"
                                size={12}
                                class="tint-ink-secondary"
                              />
                            </Button>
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
                if (target.node_kind === "folder") {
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
      </View>

      {/* Right Main Canvas: seamlessly renders Page / Table / File canvas by selected node kind */}
      <View class="flex-1 flex-col overflow-hidden bg-background" testID="workspace-canvas">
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
              onUpdateNodeMeta={(patch) => {
                const sel = selectedNode();
                if (sel) void handleUpdateNodeMeta(sel.id, patch);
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
            <FilesView />
          </View>
        </If>

        <If when={activeCanvasKind() === "empty"}>
          <View class="flex-1 items-center justify-center p-8" testID="workspace-empty-canvas">
            <ToneEmpty
              title={t("workspace.emptyCanvas")}
              description={t("workspace.emptyCanvasDesc")}
              actionLabel={t("workspace.newPage")}
              onAction={() => void handleQuickCreatePage()}
            />
          </View>
        </If>
      </View>

      {/* Rename Node Dialog (`⌘⇧R`) */}
      <ToneDialog
        open={renameTarget() !== null}
        title={t("workspace.renameTitle")}
        testID="workspace-rename-dialog"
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
              busy={renamingNode()}
              testID="workspace-confirm-rename"
              onPress={() => void handleConfirmRename()}
            />
          </View>
        }
      >
        <ToneInput
          label={t("pages.nameLabel")}
          value={renameValue()}
          placeholder={t("workspace.renamePlaceholder")}
          error={renameError()}
          autoFocus={true}
          testID="workspace-rename-input"
          onChange={(v) => {
            renameValue.set(v);
            if (renameError()) renameError.set(null);
          }}
          onSubmit={() => void handleConfirmRename()}
        />
      </ToneDialog>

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

      {/* Create Folder Dialog */}
      <ToneDialog
        open={createFolderOpen()}
        title={t("workspace.newFolder")}
        testID="workspace-create-folder-dialog"
        onClose={() => createFolderOpen.set(false)}
        footer={
          <View class="flex-row items-center gap-2">
            <ToneButton
              label={t("common.cancel")}
              variant="ghost"
              onPress={() => createFolderOpen.set(false)}
            />
            <ToneButton
              label={t("common.create")}
              variant="primary"
              busy={creatingFolder()}
              testID="workspace-confirm-create-folder"
              onPress={() => void handleConfirmCreateFolder()}
            />
          </View>
        }
      >
        <ToneInput
          label={t("pages.nameLabel")}
          value={createFolderName()}
          placeholder={t("workspace.folderPlaceholder")}
          error={createFolderError()}
          autoFocus={true}
          testID="workspace-create-folder-input"
          onChange={(v) => {
            createFolderName.set(v);
            if (createFolderError()) createFolderError.set(null);
          }}
          onSubmit={() => void handleConfirmCreateFolder()}
        />
      </ToneDialog>

      {/* Create Table Dialog */}
      <ToneDialog
        open={createTableOpen()}
        title={t("workspace.newTable")}
        testID="workspace-create-table-dialog"
        onClose={() => {
          createTableOpen.set(false);
          pendingCreateParentId.set(undefined);
        }}
        footer={
          <View class="flex-row items-center gap-2">
            <ToneButton
              label={t("common.cancel")}
              variant="ghost"
              onPress={() => {
                createTableOpen.set(false);
                pendingCreateParentId.set(undefined);
              }}
            />
            <ToneButton
              label={t("common.create")}
              variant="primary"
              busy={creatingTable()}
              testID="workspace-confirm-create-table"
              onPress={() => void handleConfirmCreateTable()}
            />
          </View>
        }
      >
        <ToneInput
          label={t("tables.tableNameLabel")}
          value={createTableName()}
          placeholder={t("tables.tableNamePlaceholder")}
          error={createTableError()}
          autoFocus={true}
          testID="workspace-create-table-input"
          onChange={(v) => {
            createTableName.set(v);
            if (createTableError()) createTableError.set(null);
          }}
          onSubmit={() => void handleConfirmCreateTable()}
        />
        <View class="gap-1.5">
          <Text class="text-xs font-medium text-ink-secondary">{t("tables.template")}</Text>
          <View class="flex-row gap-2">
            <Each
              of={getTableStarterPresets() as unknown as TableStarterPreset[]}
              key={(p) => p.key}
            >
              {(preset) => (
                <ToneButton
                  label={preset().label}
                  variant="secondary"
                  size="sm"
                  selected={createTablePreset() === preset().key}
                  onPress={() => createTablePreset.set(preset().key)}
                />
              )}
            </Each>
          </View>
        </View>
      </ToneDialog>

      {/* Fallback Local Path Upload Dialog */}
      <ToneDialog
        open={uploadDialogOpen()}
        title={t("workspace.uploadFile")}
        testID="workspace-upload-dialog"
        onClose={() => {
          uploadDialogOpen.set(false);
          pendingCreateParentId.set(undefined);
        }}
        footer={
          <View class="flex-row items-center gap-2">
            <ToneButton
              label={t("common.cancel")}
              variant="ghost"
              onPress={() => {
                uploadDialogOpen.set(false);
                pendingCreateParentId.set(undefined);
              }}
            />
            <ToneButton
              label={t("files.upload")}
              variant="primary"
              busy={uploadingFile()}
              testID="workspace-confirm-upload"
              onPress={() => void handleConfirmUploadFilePath()}
            />
          </View>
        }
      >
        <ToneInput
          label={t("files.filePathLabel")}
          value={uploadFilePath()}
          placeholder={t("files.filePathPlaceholder")}
          error={uploadFileError()}
          autoFocus={true}
          testID="workspace-upload-path-input"
          onChange={(v) => {
            uploadFilePath.set(v);
            if (uploadFileError()) uploadFileError.set(null);
          }}
          onSubmit={() => void handleConfirmUploadFilePath()}
        />
      </ToneDialog>
    </View>
  );
}

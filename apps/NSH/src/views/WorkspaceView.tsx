/**
 * WorkspaceView — ADR-0005 Unified Knowledge Workspace Shell (`core.workspace`).
 *
 * - Single left unified workspace tree supporting mixed nesting of Pages / Tables / Files
 * - Prefers `GET /api/v1/spaces/{space_id}/workspace/nodes` and gracefully falls back to
 *   aggregating `listKbTree` + `listTables` when the backend returns 404 or an empty list
 * - Lightweight kind filter capsules (All / Pages / Tables / Files) + aggregated `+ New` menu
 * - Respects space plugin enablement (hides table nodes & New Table when `core.tables` is off)
 * - Seamlessly swaps right main canvas by selected node kind
 */
import { cleanup, computed, effect, type JSX, keymap, signal, Text, View } from "nsh";
import { Button, Popover, Tree, type TreeEntry, type TreeItem } from "nsh/base";
import { FileDialog } from "nsh/desktop";
import { apiClient } from "../lib/api";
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
} from "../lib/store";
import type {
  PluginItem,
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
  type ToneIconName,
  ToneInput,
  ToneTooltip,
} from "../ui";
import { FilesView } from "./FilesView";
import { PageEditorCanvas } from "./PagesView";
import { TableCanvas } from "./TablesView";
import {
  buildWorkspaceTreeItems,
  extractTargetIdFromNode,
  filterWorkspaceNodes,
  getTableStarterPresets,
  parseTargetUri,
  synthesizeWorkspaceNodesFromFallback,
  type TableStarterPreset,
} from "./workspace/workspaceData";

function iconForWorkspaceNode(node: WorkspaceNode): ToneIconName {
  switch (node.node_kind) {
    case "folder":
      return "folder";
    case "table":
      return "table-2";
    case "file":
      return "file-text";
    default:
      return "book-open";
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

  const unbindEscape = keymap.bind(
    "escape",
    () => {
      if (searchOpen()) {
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

  cleanup(() => {
    unbindEscape();
  });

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

  const treeItems = computed<TreeItem[]>(() => buildWorkspaceTreeItems(visibleNodes()));

  const selectedNode = computed<WorkspaceNode | null>(() => {
    const id = selectedNodeId();
    if (!id) return null;
    const found = nodeById().get(id) ?? null;
    if (found && disabledPlugins().has(found.provider_plugin)) return null;
    return found;
  });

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

  const selectWorkspaceNode = (node: WorkspaceNode, syncRoute = true) => {
    selectedNodeId.set(node.id);
    if (node.node_kind === "folder") {
      expandedIds.update((ids) => (ids.includes(node.id) ? ids : [...ids, node.id]));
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
    expandedIds.set(
      resolved
        .filter((n) => n.node_kind === "folder" || resolved.some((c) => c.parent_id === n.id))
        .map((n) => n.id),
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
    const params = activeRouteParams();
    const list = nodes();
    void Promise.resolve().then(() => {
      if (params.workspaceKind && params.workspaceKind !== "all") {
        if (params.workspaceKind === "table" && !tablesEnabled()) {
          kindFilter.set("all");
        } else {
          kindFilter.set(params.workspaceKind);
        }
      }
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

  const activeParentFolderId = (): string | null => {
    const sel = selectedNode();
    if (!sel) return null;
    if (sel.node_kind === "folder") return extractTargetIdFromNode(sel);
    const parent = sel.parent_id ? nodeById().get(sel.parent_id) : null;
    return parent?.node_kind === "folder" ? extractTargetIdFromNode(parent) : null;
  };

  const activeParentWorkspaceNodeId = (): string | null => {
    const sel = selectedNode();
    if (!sel) return null;
    if (sel.node_kind === "folder") return sel.id;
    return sel.parent_id ?? null;
  };

  const handleQuickCreatePage = async () => {
    createMenuOpen.set(false);
    const spaceId = activeSpaceId();
    const title = t("workspace.untitledPage");
    try {
      const created = await apiClient.createKbNode(spaceId, {
        title,
        kind: "page",
        parent_id: activeParentFolderId(),
        content_markdown: "",
      });
      const fallbackNode: WorkspaceNode = {
        id: `kb:${created.id}`,
        space_id: spaceId,
        parent_id: activeParentWorkspaceNodeId(),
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
            parent_id: activeParentWorkspaceNodeId(),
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
      selectWorkspaceNode(registered);
      pushToast({ title: t("workspace.createdPageToast", { title: created.title }), severity: "success" });
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : t("common.createFailed"),
        severity: "danger",
      });
    }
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
        parent_id: activeParentWorkspaceNodeId(),
        position: Date.now(),
        provider_plugin: "core.tables",
        node_kind: "table",
        target_uri: `fdb://${spaceId}/table/${created.id}`,
        title_cache: created.name,
        icon: "table-2",
        is_pinned: false,
        updated_at: created.updated_at,
      };
      let registered = fallbackNode;
      if (!usingFallback()) {
        try {
          registered = await apiClient.createWorkspaceNode(spaceId, {
            parent_id: activeParentWorkspaceNodeId(),
            provider_plugin: "core.tables",
            node_kind: "table",
            target_uri: fallbackNode.target_uri,
            title_cache: created.name,
            icon: "table-2",
          });
        } catch {
          // keep fallback node
        }
      }
      animateLayout(160);
      nodes.update((list) => [...list, registered]);
      createTableOpen.set(false);
      createTableName.set("");
      selectWorkspaceNode(registered);
      pushToast({ title: t("workspace.createdTableToast", { name: created.name }), severity: "success" });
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
    try {
      const created = await apiClient.createKbFolder(spaceId, name, activeParentFolderId());
      const fallbackNode: WorkspaceNode = {
        id: `kb:${created.id}`,
        space_id: spaceId,
        parent_id: activeParentWorkspaceNodeId(),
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
            parent_id: activeParentWorkspaceNodeId(),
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
      expandedIds.update((ids) => [...ids, registered.id]);
      createFolderOpen.set(false);
      createFolderName.set("");
    } catch (err) {
      createFolderError.set(err instanceof Error ? err.message : t("common.createFailed"));
    } finally {
      creatingFolder.set(false);
    }
  };

  const registerUploadedFileNode = async (uploaded: { id: string; title: string; updated_at: string }) => {
    const spaceId = activeSpaceId();
    const fallbackNode: WorkspaceNode = {
      id: `kb:${uploaded.id}`,
      space_id: spaceId,
      parent_id: activeParentWorkspaceNodeId(),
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
          parent_id: activeParentWorkspaceNodeId(),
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
    selectWorkspaceNode(registered);
  };

  const handleTriggerUploadFile = async () => {
    createMenuOpen.set(false);
    try {
      const picked = await FileDialog.openFile({
        title: t("files.uploadToSpace"),
        buttonLabel: t("files.upload"),
      });
      if (!picked) return;
      uploadingFile.set(true);
      try {
        const uploaded = await apiClient.uploadKbLocalFile(
          activeSpaceId(),
          picked,
          activeParentFolderId(),
        );
        await registerUploadedFileNode(uploaded);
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
    try {
      const uploaded = await apiClient.uploadKbLocalFile(
        activeSpaceId(),
        rawPath,
        activeParentFolderId(),
      );
      await registerUploadedFileNode(uploaded);
      uploadDialogOpen.set(false);
      uploadFilePath.set("");
      pushToast({ title: t("files.uploadedToast", { name: uploaded.title }), severity: "success" });
    } catch (err) {
      uploadFileError.set(err instanceof Error ? err.message : t("files.uploadFailed"));
    } finally {
      uploadingFile.set(false);
    }
  };

  let lastNewSeq = newItemRequest().seq;
  effect(() => {
    const req = newItemRequest();
    if (req.seq !== lastNewSeq) {
      lastNewSeq = req.seq;
      if (req.route === "workspace") {
        void Promise.resolve().then(() => {
          if (activeCanvasKind() === "table" && tablesEnabled()) {
            createTableName.set("");
            createTableError.set(null);
            createTableOpen.set(true);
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

  return (
    <View class="flex-1 flex-row bg-background overflow-hidden" testID="workspace-view">
      {/* Left 272px Unified Knowledge Workspace Tree */}
      <View class="w-[272px] bg-sidebar border-r border-border flex-col shrink-0">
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
                  class="h-7 px-2 flex-row items-center gap-1 rounded-full border border-border hover:bg-tint-field active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring"
                  onPress={() => createMenuOpen.update((v) => !v)}
                >
                  <ToneIcon name="plus" size={13} class="tint-foreground" />
                  <Text class="text-xs font-medium text-foreground">{t("workspace.newMenu")}</Text>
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
                  onPress={() => {
                    createMenuOpen.set(false);
                    createTableName.set("");
                    createTableError.set(null);
                    createTableOpen.set(true);
                  }}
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
                  onPress={() => void handleTriggerUploadFile()}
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

        {/* Lightweight Kind Filter Capsules */}
        <View
          class="px-3 pb-2 flex-row items-center gap-1"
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
                  class={`px-2.5 py-1 rounded-full active:scale-[0.97] focus-visible:outline-2 focus-visible:outline-ring ${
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

        {/* On-demand Search Input */}
        <If when={searchOpen()}>
          <View class="px-3 pb-2">
            <ToneInput
              value={searchRaw()}
              placeholder={t("workspace.searchPlaceholder")}
              autoFocus={true}
              testID="workspace-tree-search"
              onChange={(v) => searchRaw.set(v)}
              onCommittedChange={(v) => searchCommitted.set(v)}
            />
          </View>
        </If>

        {/* Unified Mixed-Nesting Tree */}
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
              renderItem={(entry: TreeEntry) => {
                const node = nodeById().get(entry.id);
                const isSelected = selectedNodeId() === entry.id;
                return (
                  <View
                    class="flex-row items-center gap-2 py-1.5 pr-2 flex-1 min-w-0"
                    style={{ paddingLeft: 10 + entry.depth * 14 }}
                    testID={`workspace-node-${entry.id}`}
                  >
                    <ToneIcon
                      name={node ? iconForWorkspaceNode(node) : "book-open"}
                      size={14}
                      class={isSelected ? "tint-foreground" : "tint-ink-tertiary"}
                    />
                    <Text
                      class={`text-sm truncate flex-1 ${
                        isSelected ? "font-medium text-foreground" : "text-foreground"
                      }`}
                    >
                      {entry.label}
                    </Text>
                    <If when={Boolean(node?.is_pinned)}>
                      <View class="h-1.5 w-1.5 rounded-full bg-ink-tertiary shrink-0" />
                    </If>
                  </View>
                );
              }}
              onSelectedChange={({ selected }) => {
                const target = nodeById().get(selected);
                if (!target) return;
                if (target.node_kind === "folder") {
                  selectedNodeId.set(target.id);
                  expandedIds.update((ids) =>
                    ids.includes(selected)
                      ? ids.filter((id) => id !== selected)
                      : [...ids, selected],
                  );
                } else {
                  selectWorkspaceNode(target);
                }
              }}
              onAction={({ id }) => {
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
          <View class="flex-1 overflow-hidden" testID={`workspace-page-canvas-${selectedPageTargetId() ?? "default"}`}>
            <PageEditorCanvas
              hideSidebar={true}
              pageId={selectedPageTargetId()}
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
                } else if (parsed.kind === "page" || parsed.kind === "kb" || parsed.kind === "document") {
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
        onClose={() => createTableOpen.set(false)}
        footer={
          <View class="flex-row items-center gap-2">
            <ToneButton
              label={t("common.cancel")}
              variant="ghost"
              onPress={() => createTableOpen.set(false)}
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
        onClose={() => uploadDialogOpen.set(false)}
        footer={
          <View class="flex-row items-center gap-2">
            <ToneButton
              label={t("common.cancel")}
              variant="ghost"
              onPress={() => uploadDialogOpen.set(false)}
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

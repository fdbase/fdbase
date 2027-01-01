/**
 * Zero-friction table creation & extension plugin resource node creation helpers for `WorkspaceView`.
 */
import type { Signal } from "nsh";
import { apiClient } from "../../lib/api";
import { t } from "../../lib/i18n";
import { activeSpaceId, pushToast } from "../../lib/store";
import type { WorkspaceNode } from "../../lib/types";
import {
  resolveWorkspaceCreateIcon,
  type WorkspaceCreateNodeOption,
} from "../../lib/workspaceCreateApi";
import { animateLayout } from "../../ui";
import {
  getTableStarterPresets,
  isVirtualMemoryNode,
  registerOrResolveWorkspaceNode,
} from "./workspaceData";

export interface WorkspaceQuickCreateDeps {
  nodes: Signal<WorkspaceNode[]>;
  createMenuOpen: Signal<boolean>;
  isEn: () => boolean;
  usingFallback: () => boolean;
  tablesEnabled: () => boolean;
  nodeById: () => Map<string, WorkspaceNode>;
  activeParentWorkspaceNodeId: () => string | null;
  applyRegisteredNode: (registered: WorkspaceNode, reloadedNodes: WorkspaceNode[] | null) => void;
  ensureExpanded: (nodeId: string | null | undefined) => void;
  selectWorkspaceNode: (node: WorkspaceNode, syncRoute?: boolean, recordHistory?: boolean) => void;
}

export function createWorkspaceQuickCreateActions(deps: WorkspaceQuickCreateDeps) {
  const resolveSafeParent = (explicitParentNodeId?: string | null): string | null => {
    const raw =
      explicitParentNodeId !== undefined
        ? explicitParentNodeId
        : deps.activeParentWorkspaceNodeId();
    return raw && isVirtualMemoryNode(deps.nodeById().get(raw)) ? null : raw;
  };

  const handleQuickCreateTable = async (explicitParentNodeId?: string | null) => {
    deps.createMenuOpen.set(false);
    if (!deps.tablesEnabled()) {
      pushToast({ title: t("workspace.tableDisabledNotice"), severity: "warning" });
      return;
    }
    const spaceId = activeSpaceId();
    const parentNodeId = resolveSafeParent(explicitParentNodeId);
    const name = deps.isEn() ? "Untitled Table" : "未命名表格";
    const presets = getTableStarterPresets();
    const preset = presets.find((p) => p.key === "tasks") ?? presets[0];
    try {
      const created = await apiClient.createTable(spaceId, { name, fields: preset.fields });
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
        usingFallback: deps.usingFallback(),
      });
      animateLayout(160);
      deps.applyRegisteredNode(registered, reloadedNodes);
      if (parentNodeId) deps.ensureExpanded(parentNodeId);
      deps.selectWorkspaceNode(registered);
      pushToast({ title: t("workspace.createdTableToast", { name: created.name }), severity: "success" });
    } catch (err) {
      pushToast({ title: err instanceof Error ? err.message : t("tables.createTableFailed"), severity: "danger" });
    }
  };

  const handleCreateResourcePluginNode = async (
    option: WorkspaceCreateNodeOption,
    explicitParentNodeId?: string | null,
  ) => {
    deps.createMenuOpen.set(false);
    const spaceId = activeSpaceId();
    const parentNodeId = resolveSafeParent(explicitParentNodeId);
    const rawKind = (option.node_kind || option.provider_plugin.replace(/^ext\./, "") || "resource")
      .trim()
      .toLowerCase();
    const title = (deps.isEn() ? option.title_en : option.title_zh).trim() || rawKind;
    const iconName = resolveWorkspaceCreateIcon(option.icon, "blocks");
    const fallbackNode: WorkspaceNode = {
      id: `${option.provider_plugin}:${Date.now().toString(36)}`,
      space_id: spaceId,
      parent_id: parentNodeId,
      position: Date.now(),
      provider_plugin: option.provider_plugin,
      node_kind: rawKind,
      target_uri: `fdb://${spaceId}/${rawKind}/${Date.now().toString(36)}`,
      title_cache: title,
      icon: iconName,
      is_pinned: false,
      updated_at: new Date().toISOString(),
    };
    let registered = fallbackNode;
    if (!deps.usingFallback()) {
      try {
        registered = await apiClient.createWorkspaceNode(spaceId, {
          parent_id: parentNodeId,
          provider_plugin: option.provider_plugin,
          node_kind: rawKind,
          target_uri: fallbackNode.target_uri,
          title_cache: title,
          icon: iconName,
        });
      } catch (err) {
        pushToast({ title: err instanceof Error ? err.message : t("common.createFailed"), severity: "danger" });
        return;
      }
    }
    animateLayout(160);
    deps.nodes.update((list) => [...list, registered]);
    if (parentNodeId) deps.ensureExpanded(parentNodeId);
    deps.selectWorkspaceNode(registered);
    pushToast({ title: deps.isEn() ? `Created "${title}"` : `已新建「${title}」`, severity: "success" });
  };

  return { handleQuickCreateTable, handleCreateResourcePluginNode };
}

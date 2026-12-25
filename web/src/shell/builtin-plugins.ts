import {
  BarChart3,
  Blocks,
  CheckSquare,
  FolderKanban,
  MessageSquare,
  Network,
  Settings,
  Table2,
  Workflow,
} from "lucide-react";
import { createElement, lazy } from "react";

import { registerNavigationResolver } from "../lib/navigation.ts";
import {
  createWorkspaceShellPlugins,
  WORKSPACE_SHELL_PLUGIN_IDS,
} from "./builtin-plugins-workspace.ts";
import {
  type ShellPluginDefinition,
  type ShellPluginRegistry,
  type ShellSlotEntry,
  type ShellViewRenderContext,
  shellPluginRegistry,
} from "./plugin-registry.ts";
import { useShellAuth, useShellNavigation, useShellSpace } from "./shell-hooks.ts";

export interface SettingsTabSlotPayload {
  refreshTick: number;
}

export interface SpaceRightPanelBuiltinPayload {
  space: {
    slug: string;
    model_policy?: string;
  };
  onCountChange?: () => void;
  onOpenConflictFile?: (relPath: string) => void;
}

const SpacesView = lazy(() =>
  import("../components/SpacesView.tsx").then((m) => ({ default: m.SpacesView })),
);
const SpacesCloudTab = lazy(() =>
  import("../components/spaces/SpacesCloudTab.tsx").then((m) => ({
    default: m.SpacesCloudTab,
  })),
);
const SpacesConnectorsTab = lazy(() =>
  import("../components/spaces/SpacesConnectorsTab.tsx").then((m) => ({
    default: m.SpacesConnectorsTab,
  })),
);
const TablesView = lazy(() =>
  import("../components/TablesView.tsx").then((m) => ({ default: m.TablesView })),
);
const OntologyStudioView = lazy(() =>
  import("../components/ontology/OntologyStudioView.tsx").then((m) => ({
    default: m.OntologyStudioView,
  })),
);
const ApprovalsView = lazy(() =>
  import("../components/ApprovalsView.tsx").then((m) => ({ default: m.ApprovalsView })),
);
const WorkflowsView = lazy(() =>
  import("../components/WorkflowsView.tsx").then((m) => ({ default: m.WorkflowsView })),
);
const DevStudioView = lazy(() =>
  import("../components/DevStudioView.tsx").then((m) => ({ default: m.DevStudioView })),
);
const DashboardView = lazy(() =>
  import("../components/DashboardView.tsx").then((m) => ({ default: m.DashboardView })),
);
const SettingsView = lazy(() =>
  import("../components/SettingsView.tsx").then((m) => ({ default: m.SettingsView })),
);
const SettingsChannelsTab = lazy(() =>
  import("../components/SettingsChannelsTab.tsx").then((m) => ({
    default: m.SettingsChannelsTab,
  })),
);

/**
 * Pure helper evaluating whether the optional Workspace Suite should be compiled into
 * the bundle for a given `VITE_FDBASE_PROFILE` value (`minimal`, `base`, `fde` prune it;
 * `workspace`, `enterprise`, or unset include it).
 */
export function isWorkspaceSuiteCompiledForProfile(rawProfile?: string): boolean {
  const normalized = (rawProfile ?? "").trim().toLowerCase();
  return normalized !== "minimal" && normalized !== "base" && normalized !== "fde";
}

/**
 * Compile-time Vite profile gate (`VITE_FDBASE_PROFILE=minimal|base|fde|workspace|enterprise`).
 * When set to `"minimal"`, `"base"`, or `"fde"`, Vite replaces `import.meta.env.VITE_FDBASE_PROFILE`
 * at build time and Rollup dead-code-eliminates `builtin-plugins-workspace.ts` plus every lazy
 * office-suite view chunk. Defaults to `true` (full workspace suite included) when unset or `"workspace"`/`"enterprise"`.
 */
function readCompileTimeProfile(): string | undefined {
  try {
    const viteProfile = import.meta.env.VITE_FDBASE_PROFILE;
    if (typeof viteProfile === "string" && viteProfile.trim() !== "") {
      return viteProfile;
    }
  } catch {
    // Non-Vite runtime (e.g. Node unit tests where import.meta.env is undefined)
  }
  const maybeProc = (globalThis as { process?: { env?: Record<string, string | undefined> } })
    .process;
  return maybeProc?.env?.VITE_FDBASE_PROFILE;
}

export const WORKSPACE_SUITE_COMPILED_IN: boolean =
  isWorkspaceSuiteCompiledForProfile(readCompileTimeProfile());

export const CORE_SHELL_PLUGIN_IDS = [
  "builtin:spaces",
  "builtin:tables",
  "builtin:ontology",
  "builtin:approvals",
  "builtin:workflows",
  "builtin:dev_studio",
  "builtin:dashboard",
  "builtin:settings",
] as const;

export const BUILTIN_SHELL_PLUGIN_IDS: ReadonlyArray<string> = WORKSPACE_SUITE_COMPILED_IN
  ? [...WORKSPACE_SHELL_PLUGIN_IDS, ...CORE_SHELL_PLUGIN_IDS]
  : [...CORE_SHELL_PLUGIN_IDS];

function renderSpacesElement(
  args: Pick<
    ShellViewRenderContext,
    | "currentSpace"
    | "vaultTargetFile"
    | "routeQuery"
    | "setVaultTargetFile"
    | "setRouteQuery"
    | "navigateTo"
    | "onNavigateUri"
  > & { currentUserId: string | undefined },
) {
  if (!args.currentSpace) return null;
  return createElement(SpacesView, {
    key: args.currentSpace.slug,
    space: args.currentSpace,
    currentUserId: args.currentUserId,
    initialFilePath: args.vaultTargetFile,
    initialTab: args.routeQuery?.tab ?? null,
    onInitialFileHandled: () => args.setVaultTargetFile(null),
    onInitialTabHandled: () => args.setRouteQuery(null),
    onStartAgentInSpace: (slug: string) => {
      const caps = shellPluginRegistry.getCapabilitiesSnapshot();
      args.navigateTo(caps.isNavEnabled("hub") ? "hub" : caps.defaultNav, { spaceSlug: slug });
    },
    onNavigateUri: args.onNavigateUri,
  });
}

function BuiltinSpacesRouteView() {
  const { currentUserId } = useShellAuth();
  const { currentSpace } = useShellSpace();
  const {
    vaultTargetFile,
    routeQuery,
    setVaultTargetFile,
    setRouteQuery,
    navigateTo,
    onNavigateUri,
  } = useShellNavigation();
  return renderSpacesElement({
    currentSpace,
    currentUserId,
    vaultTargetFile,
    routeQuery,
    setVaultTargetFile,
    setRouteQuery,
    navigateTo,
    onNavigateUri,
  });
}

function renderTablesElement(
  args: Pick<
    ShellViewRenderContext,
    | "spaces"
    | "selectedSpaceSlug"
    | "setSelectedSpaceSlug"
    | "onRefreshPendingApprovals"
    | "routeTargetId"
    | "routeSubTarget"
    | "navigateTo"
    | "onNavigateUri"
  > & { currentUserId: string | undefined },
) {
  return createElement(TablesView, {
    spaces: args.spaces,
    selectedSpaceSlug: args.selectedSpaceSlug,
    currentUserId: args.currentUserId,
    onSelectSpace: args.setSelectedSpaceSlug,
    onOpenSourceFile: (slug: string, relPath: string) => {
      args.navigateTo("spaces", { spaceSlug: slug, target: relPath });
    },
    onSampleInstalled: args.onRefreshPendingApprovals,
    onNavigateUri: args.onNavigateUri,
    initialTargetId: args.routeTargetId ?? undefined,
    initialRecordId: args.routeSubTarget ?? undefined,
  });
}

function BuiltinTablesRouteView() {
  const { currentUserId } = useShellAuth();
  const { spaces, selectedSpaceSlug, setSelectedSpaceSlug, onRefreshPendingApprovals } =
    useShellSpace();
  const { routeTargetId, routeSubTarget, navigateTo, onNavigateUri } = useShellNavigation();
  return renderTablesElement({
    spaces,
    selectedSpaceSlug,
    currentUserId,
    setSelectedSpaceSlug,
    onRefreshPendingApprovals,
    routeTargetId,
    routeSubTarget,
    navigateTo,
    onNavigateUri,
  });
}

function renderOntologyElement(
  args: Pick<
    ShellViewRenderContext,
    "spaces" | "selectedSpaceSlug" | "setSelectedSpaceSlug" | "onNavigateUri"
  >,
) {
  return createElement(OntologyStudioView, {
    spaces: args.spaces,
    selectedSpaceSlug: args.selectedSpaceSlug,
    onSelectSpace: args.setSelectedSpaceSlug,
    onNavigateUri: args.onNavigateUri,
  });
}

function BuiltinOntologyRouteView() {
  const { spaces, selectedSpaceSlug, setSelectedSpaceSlug } = useShellSpace();
  const { onNavigateUri } = useShellNavigation();
  return renderOntologyElement({
    spaces,
    selectedSpaceSlug,
    setSelectedSpaceSlug,
    onNavigateUri,
  });
}

function renderApprovalsElement(
  args: Pick<
    ShellViewRenderContext,
    | "spaces"
    | "selectedSpaceSlug"
    | "onRefreshPendingApprovals"
    | "routeTargetId"
    | "navigateTo"
    | "onNavigateUri"
  > & { currentUserId: string | undefined },
) {
  return createElement(ApprovalsView, {
    spaces: args.spaces,
    selectedSpaceSlug: args.selectedSpaceSlug,
    currentUserId: args.currentUserId,
    onApprovalsChanged: args.onRefreshPendingApprovals,
    onGoToTables: () => args.navigateTo("tables"),
    onNavigateUri: args.onNavigateUri,
    initialTargetId: args.routeTargetId ?? undefined,
  });
}

function BuiltinApprovalsRouteView() {
  const { currentUserId } = useShellAuth();
  const { spaces, selectedSpaceSlug, onRefreshPendingApprovals } = useShellSpace();
  const { routeTargetId, navigateTo, onNavigateUri } = useShellNavigation();
  return renderApprovalsElement({
    spaces,
    selectedSpaceSlug,
    currentUserId,
    onRefreshPendingApprovals,
    routeTargetId,
    navigateTo,
    onNavigateUri,
  });
}

function renderWorkflowsElement(
  args: Pick<
    ShellViewRenderContext,
    | "spaces"
    | "selectedSpaceSlug"
    | "setSelectedSpaceSlug"
    | "onRefreshPendingApprovals"
    | "routeTargetId"
    | "onNavigateUri"
  >,
) {
  return createElement(WorkflowsView, {
    spaces: args.spaces,
    selectedSpaceSlug: args.selectedSpaceSlug,
    onSelectSpace: args.setSelectedSpaceSlug,
    onApprovalsChanged: args.onRefreshPendingApprovals,
    onNavigateUri: args.onNavigateUri,
    initialTargetId: args.routeTargetId ?? undefined,
  });
}

function BuiltinWorkflowsRouteView() {
  const { spaces, selectedSpaceSlug, setSelectedSpaceSlug, onRefreshPendingApprovals } =
    useShellSpace();
  const { routeTargetId, onNavigateUri } = useShellNavigation();
  return renderWorkflowsElement({
    spaces,
    selectedSpaceSlug,
    setSelectedSpaceSlug,
    onRefreshPendingApprovals,
    routeTargetId,
    onNavigateUri,
  });
}

function renderDevStudioElement(
  args: Pick<
    ShellViewRenderContext,
    | "spaces"
    | "selectedSpaceSlug"
    | "setSelectedSpaceSlug"
    | "onWorkspaceChanged"
    | "routeTargetId"
    | "onNavigateUri"
  >,
) {
  return createElement(DevStudioView, {
    spaces: args.spaces,
    selectedSpaceSlug: args.selectedSpaceSlug,
    onSelectSpace: args.setSelectedSpaceSlug,
    onWorkspaceChanged: args.onWorkspaceChanged,
    onNavigateUri: args.onNavigateUri,
    initialTargetId: args.routeTargetId ?? undefined,
  });
}

function BuiltinDevStudioRouteView() {
  const { spaces, selectedSpaceSlug, setSelectedSpaceSlug, onWorkspaceChanged } = useShellSpace();
  const { routeTargetId, onNavigateUri } = useShellNavigation();
  return renderDevStudioElement({
    spaces,
    selectedSpaceSlug,
    setSelectedSpaceSlug,
    onWorkspaceChanged,
    routeTargetId,
    onNavigateUri,
  });
}

function renderDashboardElement(
  args: Pick<ShellViewRenderContext, "spaces" | "navigateTo" | "onNavigateUri"> & {
    baseCurrency: string;
  },
) {
  return createElement(DashboardView, {
    spaces: args.spaces,
    baseCurrencyFallback: args.baseCurrency || "USD",
    onGoToApprovals: () => args.navigateTo("approvals"),
    onNavigateUri: args.onNavigateUri,
  });
}

function BuiltinDashboardRouteView() {
  const { baseCurrency } = useShellAuth();
  const { spaces } = useShellSpace();
  const { navigateTo, onNavigateUri } = useShellNavigation();
  return renderDashboardElement({
    spaces,
    baseCurrency,
    navigateTo,
    onNavigateUri,
  });
}

function renderSettingsElement(
  args: Pick<
    ShellViewRenderContext,
    | "auth"
    | "authDisabled"
    | "spaces"
    | "canReadSystemInfo"
    | "updateStatus"
    | "setUpdateStatus"
    | "onSettingsSignOut"
    | "onProvidersChanged"
    | "onOrgUpdated"
    | "onUserUpdated"
    | "onNavigateUri"
    | "routeTargetId"
    | "routeQuery"
  >,
) {
  return createElement(SettingsView, {
    auth: args.auth,
    authDisabled: args.authDisabled,
    spaces: args.spaces,
    updateStatus: args.canReadSystemInfo ? args.updateStatus : null,
    onUpdateStatusChange: args.setUpdateStatus,
    onSignOut: args.onSettingsSignOut,
    onProvidersChanged: args.onProvidersChanged,
    onOrgUpdated: args.onOrgUpdated,
    onUserUpdated: args.onUserUpdated,
    onNavigateUri: args.onNavigateUri,
    initialTargetId: args.routeTargetId ?? undefined,
    initialTabQuery: args.routeQuery?.tab,
  });
}

function BuiltinSettingsRouteView() {
  const {
    auth,
    authDisabled,
    canReadSystemInfo,
    updateStatus,
    setUpdateStatus,
    onSettingsSignOut,
    onProvidersChanged,
    onOrgUpdated,
    onUserUpdated,
  } = useShellAuth();
  const { spaces } = useShellSpace();
  const { routeTargetId, routeQuery, onNavigateUri } = useShellNavigation();
  return renderSettingsElement({
    auth,
    authDisabled,
    spaces,
    canReadSystemInfo,
    updateStatus,
    setUpdateStatus,
    onSettingsSignOut,
    onProvidersChanged,
    onOrgUpdated,
    onUserUpdated,
    onNavigateUri,
    routeTargetId,
    routeQuery,
  });
}

const CORE_SHELL_PLUGINS: ReadonlyArray<ShellPluginDefinition> = [
  {
    id: "builtin:spaces",
    setup(ctx) {
      ctx.registerSlot({
        id: "nav.spaces",
        slot: "nav.workspace",
        navKey: "spaces",
        order: 20,
        labelKey: "nav.vault",
        title: "Spaces",
        titleZh: "知识空间",
        icon: "folder-kanban",
        iconComponent: FolderKanban,
        extensionSlug: "ext-vfs",
        extensionAliases: ["mod-vfs", "spaces", "vfs"],
        renderTier: "builtin",
      });
      ctx.registerSlot({
        id: "route.spaces",
        slot: "view.route",
        navKey: "spaces",
        order: 20,
        labelKey: "nav.vault",
        routeSlugs: ["spaces", "vault"],
        hashFormat: "spaces",
        uriKinds: ["space", "file", "code"],
        uriProviders: ["vfs", "kb", "git", "gitkb", "ext:gitkb", "ext:git", "cloud", "cloudassets"],
        uriKindQueryDefaults: { code: { tab: "git" } },
        extensionSlug: "ext-vfs",
        extensionAliases: ["mod-vfs", "spaces", "vfs"],
        keepNavOnSpaceSwitch: true,
        renderTier: "builtin",
        lazyComponent: SpacesView,
        component: BuiltinSpacesRouteView,
        renderView: (viewCtx: ShellViewRenderContext) =>
          renderSpacesElement({ ...viewCtx, currentUserId: viewCtx.auth?.user?.id }),
      });
      ctx.registerSlot({
        id: "ctx.spaces.files",
        slot: "hub.contextProvider",
        navKey: "spaces",
        order: 10,
        labelKey: "nav.vault",
        title: "Space Files",
        titleZh: "空间文件",
        extensionSlug: "ext-vfs",
        extensionAliases: ["mod-vfs", "spaces", "vfs"],
        renderTier: "builtin",
      });
      ctx.registerSlot<SpaceRightPanelBuiltinPayload>({
        id: "space.panel.cloud",
        slot: "space.rightPanel",
        order: 20,
        title: "Cloud Drives & Sync Conflicts",
        titleZh: "外部云盘与同步冲突",
        icon: "cloud",
        extensionSlug: "mod-cloud-assets",
        extensionAliases: ["ext-cloud-assets", "cloud-assets", "cloudassets", "ext-cloudassets"],
        renderTier: "builtin",
        lazyComponent: SpacesCloudTab,
        render: (payload) =>
          createElement(SpacesCloudTab, {
            spaceSlug: payload.space.slug,
            isLocalOnlySpace: payload.space.model_policy === "local_only",
            onCountChange: payload.onCountChange,
            onOpenConflictFile: payload.onOpenConflictFile ?? (() => {}),
          }),
      });
      ctx.registerSlot<SpaceRightPanelBuiltinPayload>({
        id: "spaces.kb-connectors",
        slot: "space.rightPanel",
        order: 30,
        title: "External KB Connectors",
        titleZh: "外部知识库连接器",
        icon: "plug-zap",
        extensionSlug: "kb-connectors",
        extensionAliases: ["ext-kb-connectors", "kbconnectors"],
        renderTier: "builtin",
        lazyComponent: SpacesConnectorsTab,
        render: (payload) =>
          createElement(SpacesConnectorsTab, {
            spaceSlug: payload.space.slug,
            onCountChange: payload.onCountChange,
          }),
      });
    },
  },
  {
    id: "builtin:tables",
    setup(ctx) {
      ctx.registerSlot({
        id: "nav.tables",
        slot: "nav.workspace",
        navKey: "tables",
        order: 40,
        labelKey: "nav.tables",
        title: "Tables",
        titleZh: "多维表格",
        icon: "table-2",
        iconComponent: Table2,
        extensionSlug: "mod-tables",
        extensionAliases: ["ext-tables", "tables"],
        renderTier: "builtin",
      });
      ctx.registerSlot({
        id: "route.tables",
        slot: "view.route",
        navKey: "tables",
        order: 40,
        labelKey: "nav.tables",
        routeSlugs: ["tables"],
        hashFormat: "tables",
        uriKinds: ["table", "record"],
        uriProviders: ["tables", "ext:tables"],
        extensionSlug: "mod-tables",
        extensionAliases: ["ext-tables", "tables"],
        showHeaderSpaceContext: true,
        keepNavOnSpaceSwitch: true,
        renderTier: "builtin",
        lazyComponent: TablesView,
        component: BuiltinTablesRouteView,
        renderView: (viewCtx: ShellViewRenderContext) =>
          renderTablesElement({ ...viewCtx, currentUserId: viewCtx.auth?.user?.id }),
      });
      ctx.registerSlot({
        id: "ctx.tables.records",
        slot: "hub.contextProvider",
        navKey: "tables",
        order: 30,
        labelKey: "nav.tables",
        title: "Structured Tables",
        titleZh: "多维表数据",
        extensionSlug: "mod-tables",
        extensionAliases: ["ext-tables", "tables"],
        renderTier: "builtin",
      });
    },
  },
  {
    id: "builtin:ontology",
    setup(ctx) {
      ctx.registerSlot({
        id: "nav.ontology",
        slot: "nav.workspace",
        navKey: "ontology",
        order: 45,
        labelKey: "nav.ontology",
        title: "Ontology",
        titleZh: "数据本体",
        icon: "network",
        iconComponent: Network,
        extensionSlug: "mod-ontology",
        extensionAliases: [
          "ext-ontology",
          "ontology",
          "mod-connectors",
          "ext-connectors",
          "connectors",
        ],
        renderTier: "builtin",
      });
      ctx.registerSlot({
        id: "route.ontology",
        slot: "view.route",
        navKey: "ontology",
        order: 45,
        labelKey: "nav.ontology",
        routeSlugs: ["ontology", "data-foundation"],
        hashFormat: "standard",
        uriKinds: ["ontology", "connector"],
        uriProviders: ["ontology", "connectors", "ext:ontology", "ext:connectors"],
        extensionSlug: "mod-ontology",
        extensionAliases: [
          "ext-ontology",
          "ontology",
          "mod-connectors",
          "ext-connectors",
          "connectors",
        ],
        showHeaderSpaceContext: true,
        keepNavOnSpaceSwitch: true,
        renderTier: "builtin",
        lazyComponent: OntologyStudioView,
        component: BuiltinOntologyRouteView,
        renderView: (viewCtx: ShellViewRenderContext) => renderOntologyElement(viewCtx),
      });
    },
  },
  {
    id: "builtin:approvals",
    setup(ctx) {
      ctx.registerSlot({
        id: "nav.approvals",
        slot: "nav.operations",
        navKey: "approvals",
        order: 10,
        labelKey: "nav.approvals",
        mobileLabelKey: "nav.mobile.approvals",
        title: "Approvals",
        titleZh: "待我拍板",
        icon: "check-square",
        iconComponent: CheckSquare,
        alwaysEnabled: true,
        renderTier: "builtin",
        resolveBadgeCount: ({ pendingApprovalsCount }) =>
          pendingApprovalsCount > 0 ? pendingApprovalsCount : undefined,
      });
      ctx.registerSlot({
        id: "route.approvals",
        slot: "view.route",
        navKey: "approvals",
        order: 60,
        labelKey: "nav.approvals",
        routeSlugs: ["approvals"],
        hashFormat: "standard",
        uriKinds: ["approval"],
        uriProviders: ["approvals", "ext:approvals"],
        alwaysEnabled: true,
        keepNavOnSpaceSwitch: false,
        renderTier: "builtin",
        lazyComponent: ApprovalsView,
        component: BuiltinApprovalsRouteView,
        renderView: (viewCtx: ShellViewRenderContext) =>
          renderApprovalsElement({ ...viewCtx, currentUserId: viewCtx.auth?.user?.id }),
      });
    },
  },
  {
    id: "builtin:workflows",
    setup(ctx) {
      ctx.registerSlot({
        id: "nav.workflows",
        slot: "nav.operations",
        navKey: "workflows",
        order: 20,
        labelKey: "nav.automations",
        title: "Automations",
        titleZh: "自动化",
        icon: "workflow",
        iconComponent: Workflow,
        extensionSlug: "mod-workflows",
        extensionAliases: ["ext-workflows", "workflows", "automations"],
        renderTier: "builtin",
      });
      ctx.registerSlot({
        id: "route.workflows",
        slot: "view.route",
        navKey: "workflows",
        order: 70,
        labelKey: "nav.automations",
        routeSlugs: ["workflows", "automations"],
        hashFormat: "standard",
        uriKinds: ["workflow"],
        uriProviders: ["workflows", "ext:workflows"],
        extensionSlug: "mod-workflows",
        extensionAliases: ["ext-workflows", "workflows", "automations"],
        showHeaderSpaceContext: true,
        keepNavOnSpaceSwitch: true,
        renderTier: "builtin",
        lazyComponent: WorkflowsView,
        component: BuiltinWorkflowsRouteView,
        renderView: (viewCtx: ShellViewRenderContext) => renderWorkflowsElement(viewCtx),
      });
    },
  },
  {
    id: "builtin:dev_studio",
    setup(ctx) {
      ctx.registerSlot({
        id: "nav.dev_studio",
        slot: "nav.operations",
        navKey: "dev_studio",
        order: 30,
        labelKey: "nav.devStudio",
        title: "Dev Studio",
        titleZh: "开发工作台",
        icon: "blocks",
        iconComponent: Blocks,
        extensionSlug: "mod-dev-studio",
        extensionAliases: ["ext-dev-studio", "dev-studio", "dev_studio", "devstudio"],
        renderTier: "builtin",
      });
      ctx.registerSlot({
        id: "route.dev_studio",
        slot: "view.route",
        navKey: "dev_studio",
        order: 80,
        labelKey: "nav.devStudio",
        routeSlugs: ["dev-studio", "dev_studio"],
        hashFormat: "standard",
        uriKinds: ["app"],
        uriProviders: ["devstudio", "apps", "ext:dev-studio"],
        extensionSlug: "mod-dev-studio",
        extensionAliases: ["ext-dev-studio", "dev-studio", "dev_studio", "devstudio"],
        showHeaderSpaceContext: true,
        keepNavOnSpaceSwitch: true,
        renderTier: "builtin",
        lazyComponent: DevStudioView,
        component: BuiltinDevStudioRouteView,
        renderView: (viewCtx: ShellViewRenderContext) => renderDevStudioElement(viewCtx),
      });
    },
  },
  {
    id: "builtin:dashboard",
    setup(ctx) {
      ctx.registerSlot({
        id: "nav.dashboard",
        slot: "nav.operations",
        navKey: "dashboard",
        order: 40,
        labelKey: "nav.dashboard",
        mobileLabelKey: "nav.mobile.dashboard",
        title: "Dashboard",
        titleZh: "概览",
        icon: "bar-chart-3",
        iconComponent: BarChart3,
        alwaysEnabled: true,
        renderTier: "builtin",
      });
      ctx.registerSlot({
        id: "route.dashboard",
        slot: "view.route",
        navKey: "dashboard",
        order: 90,
        labelKey: "nav.dashboard",
        routeSlugs: ["dashboard"],
        hashFormat: "standard",
        uriKinds: ["dashboard"],
        keepNavOnSpaceSwitch: false,
        alwaysEnabled: true,
        renderTier: "builtin",
        lazyComponent: DashboardView,
        component: BuiltinDashboardRouteView,
        renderView: (viewCtx: ShellViewRenderContext) =>
          renderDashboardElement({
            ...viewCtx,
            baseCurrency: viewCtx.auth?.org.base_currency || "USD",
          }),
      });
    },
  },
  {
    id: "builtin:settings",
    setup(ctx) {
      ctx.registerSlot({
        id: "nav.settings",
        slot: "nav.operations",
        navKey: "settings",
        order: 50,
        labelKey: "nav.settings",
        title: "Settings",
        titleZh: "设置",
        icon: "settings",
        iconComponent: Settings,
        alwaysEnabled: true,
        renderTier: "builtin",
        resolveBadgeCount: ({ showL0UpdateDot }) => (showL0UpdateDot ? "•" : undefined),
      });
      ctx.registerSlot({
        id: "route.settings",
        slot: "view.route",
        navKey: "settings",
        order: 100,
        labelKey: "nav.settings",
        routeSlugs: ["settings"],
        hashFormat: "standard",
        uriKinds: ["settings"],
        alwaysEnabled: true,
        maxWidthClass: "mx-auto w-full max-w-[1360px]",
        keepNavOnSpaceSwitch: false,
        renderTier: "builtin",
        lazyComponent: SettingsView,
        component: BuiltinSettingsRouteView,
        renderView: (viewCtx: ShellViewRenderContext) => renderSettingsElement(viewCtx),
      });
      ctx.registerSlot<SettingsTabSlotPayload>({
        id: "settings.tab.channels",
        slot: "settings.tab",
        order: 35,
        labelKey: "settings.tab.channels",
        title: "Channels",
        titleZh: "消息通道",
        icon: "message-square",
        iconComponent: MessageSquare,
        extensionSlug: "ext-channels",
        extensionAliases: ["mod-channels", "channels"],
        renderTier: "builtin",
        lazyComponent: SettingsChannelsTab,
        meta: { tabKey: "channels", group: "daily" },
        render: (payload) =>
          createElement(SettingsChannelsTab, { refreshTick: payload.refreshTick }),
      });
    },
  },
];

/**
 * First-party modules registered through the EXACT same `ShellPluginRegistry` API as third-party plugins.
 * Every view uses `React.lazy(...)` so zero feature modules bloat the main entry chunk, and consumes
 * granular Shell Context slices (`useShellAuth`, `useShellSpace`, `useShellNavigation`) via `component`.
 */
export const BUILTIN_SHELL_PLUGINS: ReadonlyArray<ShellPluginDefinition> =
  WORKSPACE_SUITE_COMPILED_IN
    ? [...createWorkspaceShellPlugins(), ...CORE_SHELL_PLUGINS]
    : CORE_SHELL_PLUGINS;

/**
 * Registers all first-party shell plugins into `registry` and wires `lib/navigation.ts`
 * to resolve hash routes and `fdb://` URIs dynamically through `registry`.
 * Returns a LIFO disposer that cleanly unregisters every builtin plugin and disconnects the resolver.
 */
export function registerBuiltinShellPlugins(
  registry: ShellPluginRegistry = shellPluginRegistry,
  opts?: { connectNavigation?: boolean },
): () => void {
  const disposers: Array<() => void> = [];

  for (const plugin of BUILTIN_SHELL_PLUGINS) {
    disposers.push(registry.registerPlugin(plugin));
  }

  if (opts?.connectNavigation !== false) {
    disposers.push(
      registerNavigationResolver({
        resolveNavFromSlug: (slug) => registry.resolveNavFromSlug(slug),
        getSlugForNav: (nav) => registry.getSlugForNav(nav),
        getHashFormatForNav: (nav) => registry.getHashFormatForNav(nav),
        resolveRouteForFdbUri: (parsed, fallbackSpaceSlug) =>
          registry.resolveRouteForFdbUri(parsed, fallbackSpaceSlug),
        getDefaultNav: () => registry.getCapabilitiesSnapshot().defaultNav,
      }),
    );
  }

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    for (let i = disposers.length - 1; i >= 0; i--) {
      try {
        disposers[i]();
      } catch {
        // Continue LIFO teardown
      }
    }
  };
}

/**
 * Idempotently ensures built-in plugins are mounted on `shellPluginRegistry` (safe under Vite HMR).
 */
export function ensureBuiltinShellPlugins(
  registry: ShellPluginRegistry = shellPluginRegistry,
): void {
  if (!registry.hasPlugin("builtin:settings")) {
    registerBuiltinShellPlugins(registry, { connectNavigation: registry === shellPluginRegistry });
  }
}

export function resolveSlotLabel(
  entry: ShellSlotEntry,
  locale: string,
  t: (key: never) => string,
): string {
  if (entry.labelKey) {
    return t(entry.labelKey as never);
  }
  const isZh = locale.toLowerCase().startsWith("zh");
  if (isZh && entry.titleZh) return entry.titleZh;
  return entry.title ?? entry.titleZh ?? entry.navKey ?? entry.id;
}

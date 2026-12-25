import {
  BarChart3,
  Blocks,
  Bot,
  Briefcase,
  CalendarDays,
  CheckSquare,
  FolderKanban,
  Mic,
  Network,
  Settings,
  Table2,
  Workflow,
} from "lucide-react";
import { createElement, lazy } from "react";

import { registerNavigationResolver } from "../lib/navigation.ts";
import {
  type ShellPluginDefinition,
  type ShellPluginRegistry,
  type ShellSlotEntry,
  type ShellViewRenderContext,
  shellPluginRegistry,
} from "./plugin-registry.ts";
import { useShellAuth, useShellNavigation, useShellSpace } from "./shell-hooks.ts";

const HubView = lazy(() =>
  import("../components/HubView.tsx").then((m) => ({ default: m.HubView })),
);
const SpacesView = lazy(() =>
  import("../components/SpacesView.tsx").then((m) => ({ default: m.SpacesView })),
);
const SpacesConnectorsTab = lazy(() =>
  import("../components/spaces/SpacesConnectorsTab.tsx").then((m) => ({
    default: m.SpacesConnectorsTab,
  })),
);
const ProjectsView = lazy(() =>
  import("../components/ProjectsView.tsx").then((m) => ({ default: m.ProjectsView })),
);
const TablesView = lazy(() =>
  import("../components/TablesView.tsx").then((m) => ({ default: m.TablesView })),
);
const OntologyStudioView = lazy(() =>
  import("../components/ontology/OntologyStudioView.tsx").then((m) => ({
    default: m.OntologyStudioView,
  })),
);
const MeetingsView = lazy(() =>
  import("../components/MeetingsView.tsx").then((m) => ({ default: m.MeetingsView })),
);
const CalendarView = lazy(() =>
  import("../components/CalendarView.tsx").then((m) => ({ default: m.CalendarView })),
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

export const BUILTIN_SHELL_PLUGIN_IDS = [
  "builtin:hub",
  "builtin:spaces",
  "builtin:projects",
  "builtin:tables",
  "builtin:ontology",
  "builtin:meetings",
  "builtin:calendar",
  "builtin:approvals",
  "builtin:workflows",
  "builtin:dev_studio",
  "builtin:dashboard",
  "builtin:settings",
] as const;

function renderHubElement(
  args: Pick<
    ShellViewRenderContext,
    | "spaces"
    | "selectedSpaceSlug"
    | "sysInfo"
    | "demoMode"
    | "onAuthRevoked"
    | "onNavigateUri"
    | "routeTargetId"
    | "setRouteTargetId"
    | "routeQuery"
    | "setRouteQuery"
    | "newChatCounter"
    | "navigateTo"
    | "syncHash"
  >,
) {
  return createElement(HubView, {
    spaces: args.spaces,
    selectedSpaceSlug: args.selectedSpaceSlug,
    onSelectSpace: (slug: string) => args.navigateTo("hub", { spaceSlug: slug }),
    sysInfo: args.sysInfo,
    demoMode: args.demoMode,
    onOpenSettings: () => args.navigateTo("settings"),
    onAuthRevoked: args.onAuthRevoked,
    onNavigateUri: args.onNavigateUri,
    initialConversationId: args.routeTargetId,
    onInitialConversationHandled: () => args.setRouteTargetId(null),
    initialPrompt: args.routeQuery?.prompt ?? null,
    initialProjectId: args.routeQuery?.project ?? args.routeQuery?.project_id ?? null,
    onInitialRouteQueryHandled: () => args.setRouteQuery(null),
    newChatTrigger: args.newChatCounter,
    onActiveConversationChange: (convId: string | null) => {
      args.syncHash(
        {
          nav: "hub",
          spaceSlug: args.selectedSpaceSlug,
          target: convId ?? undefined,
        },
        { replace: true },
      );
    },
  });
}

function BuiltinHubRouteView() {
  const { sysInfo, demoMode, onAuthRevoked } = useShellAuth();
  const { spaces, selectedSpaceSlug } = useShellSpace();
  const {
    routeTargetId,
    setRouteTargetId,
    routeQuery,
    setRouteQuery,
    newChatCounter,
    navigateTo,
    syncHash,
    onNavigateUri,
  } = useShellNavigation();
  return renderHubElement({
    spaces,
    selectedSpaceSlug,
    sysInfo,
    demoMode,
    onAuthRevoked,
    onNavigateUri,
    routeTargetId,
    setRouteTargetId,
    routeQuery,
    setRouteQuery,
    newChatCounter,
    navigateTo,
    syncHash,
  });
}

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

function renderProjectsElement(
  args: Pick<
    ShellViewRenderContext,
    | "spaces"
    | "selectedSpaceSlug"
    | "routeTargetId"
    | "setRouteTargetId"
    | "navigateTo"
    | "syncHash"
    | "onNavigateUri"
  > & { currentUserId: string | undefined },
) {
  return createElement(ProjectsView, {
    spaces: args.spaces,
    selectedSpaceSlug: args.selectedSpaceSlug,
    currentUserId: args.currentUserId,
    onSelectSpace: (slug: string) => args.navigateTo("projects", { spaceSlug: slug }),
    onNavigateUri: args.onNavigateUri,
    initialTargetId: args.routeTargetId ?? undefined,
    onInitialTargetHandled: () => args.setRouteTargetId(null),
    onSelectedProjectChange: (projectId: string | null) => {
      args.syncHash(
        {
          nav: "projects",
          spaceSlug: args.selectedSpaceSlug,
          target: projectId ?? undefined,
        },
        { replace: true },
      );
    },
  });
}

function BuiltinProjectsRouteView() {
  const { currentUserId } = useShellAuth();
  const { spaces, selectedSpaceSlug } = useShellSpace();
  const { routeTargetId, setRouteTargetId, navigateTo, syncHash, onNavigateUri } =
    useShellNavigation();
  return renderProjectsElement({
    spaces,
    selectedSpaceSlug,
    currentUserId,
    routeTargetId,
    setRouteTargetId,
    navigateTo,
    syncHash,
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

function renderMeetingsElement(
  args: Pick<
    ShellViewRenderContext,
    | "spaces"
    | "selectedSpaceSlug"
    | "setSelectedSpaceSlug"
    | "routeTargetId"
    | "routeQuery"
    | "onNavigateUri"
  > & { currentUserId: string | undefined },
) {
  return createElement(MeetingsView, {
    spaces: args.spaces,
    selectedSpaceSlug: args.selectedSpaceSlug,
    currentUserId: args.currentUserId,
    onSelectSpace: args.setSelectedSpaceSlug,
    onNavigateUri: args.onNavigateUri,
    initialTargetId: args.routeTargetId ?? args.routeQuery?.id ?? undefined,
    initialTimestamp: args.routeQuery?.t ?? args.routeQuery?.timestamp,
  });
}

function BuiltinMeetingsRouteView() {
  const { currentUserId } = useShellAuth();
  const { spaces, selectedSpaceSlug, setSelectedSpaceSlug } = useShellSpace();
  const { routeTargetId, routeQuery, onNavigateUri } = useShellNavigation();
  return renderMeetingsElement({
    spaces,
    selectedSpaceSlug,
    currentUserId,
    setSelectedSpaceSlug,
    routeTargetId,
    routeQuery,
    onNavigateUri,
  });
}

function renderCalendarElement(
  args: Pick<
    ShellViewRenderContext,
    | "spaces"
    | "selectedSpaceSlug"
    | "setSelectedSpaceSlug"
    | "routeTargetId"
    | "setRouteTargetId"
    | "routeQuery"
    | "onNavigateUri"
  > & { currentUserId: string | undefined },
) {
  return createElement(CalendarView, {
    spaces: args.spaces,
    selectedSpaceSlug: args.selectedSpaceSlug,
    currentUserId: args.currentUserId,
    onSelectSpace: args.setSelectedSpaceSlug,
    onNavigateUri: args.onNavigateUri,
    initialTargetId: args.routeTargetId ?? args.routeQuery?.id ?? undefined,
    initialOccurrence: args.routeQuery?.occurrence,
    onInitialTargetHandled: () => args.setRouteTargetId(null),
  });
}

function BuiltinCalendarRouteView() {
  const { currentUserId } = useShellAuth();
  const { spaces, selectedSpaceSlug, setSelectedSpaceSlug } = useShellSpace();
  const { routeTargetId, setRouteTargetId, routeQuery, onNavigateUri } = useShellNavigation();
  return renderCalendarElement({
    spaces,
    selectedSpaceSlug,
    currentUserId,
    setSelectedSpaceSlug,
    routeTargetId,
    setRouteTargetId,
    routeQuery,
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

/**
 * First-party modules registered through the EXACT same `ShellPluginRegistry` API as third-party plugins.
 * Every view uses `React.lazy(...)` so zero feature modules bloat the main entry chunk, and consumes
 * granular Shell Context slices (`useShellAuth`, `useShellSpace`, `useShellNavigation`) via `component`.
 */
export const BUILTIN_SHELL_PLUGINS: ReadonlyArray<ShellPluginDefinition> = [
  {
    id: "builtin:hub",
    setup(ctx) {
      ctx.registerSlot({
        id: "nav.hub",
        slot: "nav.workspace",
        navKey: "hub",
        order: 10,
        labelKey: "nav.hub",
        title: "Hub",
        titleZh: "中枢",
        icon: "bot",
        iconComponent: Bot,
        extensionSlug: "ext-conversations",
        extensionAliases: ["mod-conversations", "conversations", "hub"],
        renderTier: "builtin",
      });
      ctx.registerSlot({
        id: "route.hub",
        slot: "view.route",
        navKey: "hub",
        order: 10,
        labelKey: "nav.hub",
        routeSlugs: ["hub"],
        hashFormat: "standard",
        uriKinds: ["conversation"],
        uriProviders: ["conversations", "chat"],
        extensionSlug: "ext-conversations",
        extensionAliases: ["mod-conversations", "conversations", "hub"],
        fullHeight: true,
        keepNavOnSpaceSwitch: true,
        renderTier: "builtin",
        lazyComponent: HubView,
        component: BuiltinHubRouteView,
        renderView: (viewCtx: ShellViewRenderContext) => renderHubElement(viewCtx),
      });
      ctx.registerSlot({
        id: "cmd.hub.new-chat",
        slot: "command.provider",
        navKey: "hub",
        order: 10,
        labelKey: "nav.hub",
        title: "New Chat",
        titleZh: "新建对话",
        extensionSlug: "ext-conversations",
        extensionAliases: ["mod-conversations", "conversations", "hub"],
        renderTier: "builtin",
      });
    },
  },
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
      ctx.registerSlot({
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
      });
    },
  },
  {
    id: "builtin:projects",
    setup(ctx) {
      ctx.registerSlot({
        id: "nav.projects",
        slot: "nav.workspace",
        navKey: "projects",
        order: 30,
        labelKey: "nav.projects",
        title: "Projects",
        titleZh: "项目",
        icon: "briefcase",
        iconComponent: Briefcase,
        extensionSlug: "mod-projects",
        extensionAliases: ["ext-projects", "projects"],
        renderTier: "builtin",
      });
      ctx.registerSlot({
        id: "route.projects",
        slot: "view.route",
        navKey: "projects",
        order: 30,
        labelKey: "nav.projects",
        routeSlugs: ["projects"],
        hashFormat: "standard",
        uriKinds: ["project", "issue"],
        uriProviders: ["projects", "ext:projects"],
        extensionSlug: "mod-projects",
        extensionAliases: ["ext-projects", "projects"],
        showHeaderSpaceContext: true,
        keepNavOnSpaceSwitch: true,
        renderTier: "builtin",
        lazyComponent: ProjectsView,
        component: BuiltinProjectsRouteView,
        renderView: (viewCtx: ShellViewRenderContext) =>
          renderProjectsElement({ ...viewCtx, currentUserId: viewCtx.auth?.user?.id }),
      });
      ctx.registerSlot({
        id: "ctx.projects.pack",
        slot: "hub.contextProvider",
        navKey: "projects",
        order: 20,
        labelKey: "nav.projects",
        title: "Project Context Pack",
        titleZh: "项目上下文包",
        extensionSlug: "mod-projects",
        extensionAliases: ["ext-projects", "projects"],
        renderTier: "builtin",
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
    id: "builtin:meetings",
    setup(ctx) {
      ctx.registerSlot({
        id: "nav.meetings",
        slot: "nav.workspace",
        navKey: "meetings",
        order: 50,
        labelKey: "nav.meetings",
        title: "Meetings",
        titleZh: "会议纪要",
        icon: "mic",
        iconComponent: Mic,
        extensionSlug: "mod-meetings",
        extensionAliases: ["ext-meetings", "meetings"],
        renderTier: "builtin",
      });
      ctx.registerSlot({
        id: "route.meetings",
        slot: "view.route",
        navKey: "meetings",
        order: 50,
        labelKey: "nav.meetings",
        routeSlugs: ["meetings"],
        hashFormat: "standard",
        uriKinds: ["meeting"],
        uriProviders: ["meetings", "ext:meetings"],
        extensionSlug: "mod-meetings",
        extensionAliases: ["ext-meetings", "meetings"],
        showHeaderSpaceContext: true,
        keepNavOnSpaceSwitch: true,
        renderTier: "builtin",
        lazyComponent: MeetingsView,
        component: BuiltinMeetingsRouteView,
        renderView: (viewCtx: ShellViewRenderContext) =>
          renderMeetingsElement({ ...viewCtx, currentUserId: viewCtx.auth?.user?.id }),
      });
      ctx.registerSlot({
        id: "ctx.meetings.transcripts",
        slot: "hub.contextProvider",
        navKey: "meetings",
        order: 40,
        labelKey: "nav.meetings",
        title: "Meeting Transcripts",
        titleZh: "会议纪要",
        extensionSlug: "mod-meetings",
        extensionAliases: ["ext-meetings", "meetings"],
        renderTier: "builtin",
      });
    },
  },
  {
    id: "builtin:calendar",
    setup(ctx) {
      ctx.registerSlot({
        id: "nav.calendar",
        slot: "nav.workspace",
        navKey: "calendar",
        order: 55,
        labelKey: "nav.calendar",
        title: "Calendar",
        titleZh: "日历",
        icon: "calendar",
        iconComponent: CalendarDays,
        extensionSlug: "mod-calendar",
        extensionAliases: ["ext-calendar", "calendar"],
        renderTier: "builtin",
      });
      ctx.registerSlot({
        id: "route.calendar",
        slot: "view.route",
        navKey: "calendar",
        order: 55,
        labelKey: "nav.calendar",
        routeSlugs: ["calendar"],
        hashFormat: "standard",
        uriKinds: ["calendar", "event"],
        uriProviders: ["calendar", "ext:calendar"],
        extensionSlug: "mod-calendar",
        extensionAliases: ["ext-calendar", "calendar"],
        showHeaderSpaceContext: true,
        keepNavOnSpaceSwitch: true,
        renderTier: "builtin",
        lazyComponent: CalendarView,
        component: BuiltinCalendarRouteView,
        renderView: (viewCtx: ShellViewRenderContext) =>
          renderCalendarElement({ ...viewCtx, currentUserId: viewCtx.auth?.user?.id }),
      });
      ctx.registerSlot({
        id: "cmd.calendar.new-event",
        slot: "command.provider",
        navKey: "calendar",
        order: 20,
        labelKey: "calendar.newEvent",
        title: "New Calendar Event",
        titleZh: "新建日程",
        extensionSlug: "mod-calendar",
        extensionAliases: ["ext-calendar", "calendar"],
        renderTier: "builtin",
      });
      ctx.registerSlot({
        id: "ctx.calendar.events",
        slot: "hub.contextProvider",
        navKey: "calendar",
        order: 50,
        labelKey: "nav.calendar",
        title: "Calendar Schedule",
        titleZh: "日程安排",
        extensionSlug: "mod-calendar",
        extensionAliases: ["ext-calendar", "calendar"],
        renderTier: "builtin",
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
    },
  },
];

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

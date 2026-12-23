import {
  BarChart3,
  Blocks,
  Bot,
  Briefcase,
  CheckSquare,
  FolderKanban,
  Mic,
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

const HubView = lazy(() =>
  import("../components/HubView.tsx").then((m) => ({ default: m.HubView })),
);
const SpacesView = lazy(() =>
  import("../components/SpacesView.tsx").then((m) => ({ default: m.SpacesView })),
);
const ProjectsView = lazy(() =>
  import("../components/ProjectsView.tsx").then((m) => ({ default: m.ProjectsView })),
);
const TablesView = lazy(() =>
  import("../components/TablesView.tsx").then((m) => ({ default: m.TablesView })),
);
const MeetingsView = lazy(() =>
  import("../components/MeetingsView.tsx").then((m) => ({ default: m.MeetingsView })),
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
  "builtin:meetings",
  "builtin:approvals",
  "builtin:workflows",
  "builtin:dev_studio",
  "builtin:dashboard",
  "builtin:settings",
] as const;

/**
 * First-party modules registered through the EXACT same `ShellPluginRegistry` API as third-party plugins.
 * Every view uses `React.lazy(...)` so zero feature modules bloat the main entry chunk.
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
        alwaysEnabled: true,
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
        alwaysEnabled: true,
        fullHeight: true,
        keepNavOnSpaceSwitch: true,
        renderTier: "builtin",
        lazyComponent: HubView,
        renderView: (viewCtx: ShellViewRenderContext) =>
          createElement(HubView, {
            spaces: viewCtx.spaces,
            selectedSpaceSlug: viewCtx.selectedSpaceSlug,
            onSelectSpace: (slug: string) => viewCtx.navigateTo("hub", { spaceSlug: slug }),
            sysInfo: viewCtx.sysInfo,
            demoMode: viewCtx.demoMode,
            onOpenSettings: () => viewCtx.navigateTo("settings"),
            onAuthRevoked: viewCtx.onAuthRevoked,
            onNavigateUri: viewCtx.onNavigateUri,
            initialConversationId: viewCtx.routeTargetId,
            onInitialConversationHandled: () => viewCtx.setRouteTargetId(null),
            initialPrompt: viewCtx.routeQuery?.prompt ?? null,
            initialProjectId: viewCtx.routeQuery?.project ?? viewCtx.routeQuery?.project_id ?? null,
            onInitialRouteQueryHandled: () => viewCtx.setRouteQuery(null),
            newChatTrigger: viewCtx.newChatCounter,
            onActiveConversationChange: (convId: string | null) => {
              viewCtx.syncHash(
                {
                  nav: "hub",
                  spaceSlug: viewCtx.selectedSpaceSlug,
                  target: convId ?? undefined,
                },
                { replace: true },
              );
            },
          }),
      });
      ctx.registerSlot({
        id: "cmd.hub.new-chat",
        slot: "command.provider",
        navKey: "hub",
        order: 10,
        labelKey: "nav.hub",
        title: "New Chat",
        titleZh: "新建对话",
        alwaysEnabled: true,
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
        renderView: (viewCtx: ShellViewRenderContext) => {
          if (!viewCtx.currentSpace) return null;
          return createElement(SpacesView, {
            key: viewCtx.currentSpace.slug,
            space: viewCtx.currentSpace,
            currentUserId: viewCtx.auth?.user?.id,
            initialFilePath: viewCtx.vaultTargetFile,
            initialTab: viewCtx.routeQuery?.tab ?? null,
            onInitialFileHandled: () => viewCtx.setVaultTargetFile(null),
            onInitialTabHandled: () => viewCtx.setRouteQuery(null),
            onStartAgentInSpace: (slug: string) => viewCtx.navigateTo("hub", { spaceSlug: slug }),
            onNavigateUri: viewCtx.onNavigateUri,
          });
        },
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
        renderView: (viewCtx: ShellViewRenderContext) =>
          createElement(ProjectsView, {
            spaces: viewCtx.spaces,
            selectedSpaceSlug: viewCtx.selectedSpaceSlug,
            currentUserId: viewCtx.auth?.user?.id,
            onSelectSpace: (slug: string) => viewCtx.navigateTo("projects", { spaceSlug: slug }),
            onNavigateUri: viewCtx.onNavigateUri,
            initialTargetId: viewCtx.routeTargetId ?? undefined,
            onInitialTargetHandled: () => viewCtx.setRouteTargetId(null),
            onSelectedProjectChange: (projectId: string | null) => {
              viewCtx.syncHash(
                {
                  nav: "projects",
                  spaceSlug: viewCtx.selectedSpaceSlug,
                  target: projectId ?? undefined,
                },
                { replace: true },
              );
            },
          }),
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
        renderView: (viewCtx: ShellViewRenderContext) =>
          createElement(TablesView, {
            spaces: viewCtx.spaces,
            selectedSpaceSlug: viewCtx.selectedSpaceSlug,
            currentUserId: viewCtx.auth?.user?.id,
            onSelectSpace: viewCtx.setSelectedSpaceSlug,
            onOpenSourceFile: (slug: string, relPath: string) => {
              viewCtx.navigateTo("spaces", { spaceSlug: slug, target: relPath });
            },
            onSampleInstalled: viewCtx.onRefreshPendingApprovals,
            onNavigateUri: viewCtx.onNavigateUri,
            initialTargetId: viewCtx.routeTargetId ?? undefined,
            initialRecordId: viewCtx.routeSubTarget ?? undefined,
          }),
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
        renderView: (viewCtx: ShellViewRenderContext) =>
          createElement(MeetingsView, {
            spaces: viewCtx.spaces,
            selectedSpaceSlug: viewCtx.selectedSpaceSlug,
            currentUserId: viewCtx.auth?.user?.id,
            onSelectSpace: viewCtx.setSelectedSpaceSlug,
            onNavigateUri: viewCtx.onNavigateUri,
            initialTargetId: viewCtx.routeTargetId ?? viewCtx.routeQuery?.id ?? undefined,
            initialTimestamp: viewCtx.routeQuery?.t ?? viewCtx.routeQuery?.timestamp,
          }),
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
        extensionSlug: "mod-approvals",
        extensionAliases: ["ext-approvals", "approvals"],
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
        extensionSlug: "mod-approvals",
        extensionAliases: ["ext-approvals", "approvals"],
        keepNavOnSpaceSwitch: false,
        renderTier: "builtin",
        lazyComponent: ApprovalsView,
        renderView: (viewCtx: ShellViewRenderContext) =>
          createElement(ApprovalsView, {
            spaces: viewCtx.spaces,
            selectedSpaceSlug: viewCtx.selectedSpaceSlug,
            currentUserId: viewCtx.auth?.user?.id,
            onApprovalsChanged: viewCtx.onRefreshPendingApprovals,
            onGoToTables: () => viewCtx.navigateTo("tables"),
            onNavigateUri: viewCtx.onNavigateUri,
            initialTargetId: viewCtx.routeTargetId ?? undefined,
          }),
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
        renderView: (viewCtx: ShellViewRenderContext) =>
          createElement(WorkflowsView, {
            spaces: viewCtx.spaces,
            selectedSpaceSlug: viewCtx.selectedSpaceSlug,
            onSelectSpace: viewCtx.setSelectedSpaceSlug,
            onApprovalsChanged: viewCtx.onRefreshPendingApprovals,
            onNavigateUri: viewCtx.onNavigateUri,
            initialTargetId: viewCtx.routeTargetId ?? undefined,
          }),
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
        renderView: (viewCtx: ShellViewRenderContext) =>
          createElement(DevStudioView, {
            spaces: viewCtx.spaces,
            selectedSpaceSlug: viewCtx.selectedSpaceSlug,
            onSelectSpace: viewCtx.setSelectedSpaceSlug,
            onWorkspaceChanged: viewCtx.onWorkspaceChanged,
            onNavigateUri: viewCtx.onNavigateUri,
            initialTargetId: viewCtx.routeTargetId ?? undefined,
          }),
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
        extensionSlug: "mod-dashboard",
        extensionAliases: ["ext-dashboard", "dashboard"],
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
        extensionSlug: "mod-dashboard",
        extensionAliases: ["ext-dashboard", "dashboard"],
        renderTier: "builtin",
        lazyComponent: DashboardView,
        renderView: (viewCtx: ShellViewRenderContext) =>
          createElement(DashboardView, {
            spaces: viewCtx.spaces,
            baseCurrencyFallback: viewCtx.auth?.org.base_currency || "USD",
            onGoToApprovals: () => viewCtx.navigateTo("approvals"),
            onNavigateUri: viewCtx.onNavigateUri,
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
        renderView: (viewCtx: ShellViewRenderContext) =>
          createElement(SettingsView, {
            auth: viewCtx.auth,
            authDisabled: viewCtx.authDisabled,
            spaces: viewCtx.spaces,
            updateStatus: viewCtx.canReadSystemInfo ? viewCtx.updateStatus : null,
            onUpdateStatusChange: viewCtx.setUpdateStatus,
            onSignOut: viewCtx.onSettingsSignOut,
            onProvidersChanged: viewCtx.onProvidersChanged,
            onOrgUpdated: viewCtx.onOrgUpdated,
            onUserUpdated: viewCtx.onUserUpdated,
            onNavigateUri: viewCtx.onNavigateUri,
            initialTargetId: viewCtx.routeTargetId ?? undefined,
            initialTabQuery: viewCtx.routeQuery?.tab,
          }),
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
  if (!registry.hasPlugin("builtin:hub")) {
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

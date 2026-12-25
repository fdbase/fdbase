import { Bot, Briefcase, CalendarDays, Mic } from "lucide-react";
import { createElement, lazy } from "react";

import type { ShellPluginDefinition, ShellViewRenderContext } from "./plugin-registry.ts";
import { useShellAuth, useShellNavigation, useShellSpace } from "./shell-hooks.ts";

export const WORKSPACE_SHELL_PLUGIN_IDS = [
  "builtin:hub",
  "builtin:projects",
  "builtin:meetings",
  "builtin:calendar",
] as const;

/**
 * Pure factory for the optional Workspace Suite plugins (`hub` [+ `agentrooms`], `projects`,
 * `meetings`, `calendar`). Keeping all `React.lazy(() => import(...))` calls inside this factory
 * ensures zero top-level side effects so Vite/Rollup dead-code-eliminates every office-suite
 * chunk completely when `VITE_FDBASE_PROFILE` is `"base"` or `"fde"`.
 */
export function createWorkspaceShellPlugins(): ReadonlyArray<ShellPluginDefinition> {
  const HubView = lazy(() =>
    import("../components/HubView.tsx").then((m) => ({ default: m.HubView })),
  );
  const ProjectsView = lazy(() =>
    import("../components/ProjectsView.tsx").then((m) => ({ default: m.ProjectsView })),
  );
  const MeetingsView = lazy(() =>
    import("../components/MeetingsView.tsx").then((m) => ({ default: m.MeetingsView })),
  );
  const CalendarView = lazy(() =>
    import("../components/CalendarView.tsx").then((m) => ({ default: m.CalendarView })),
  );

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

  return [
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
  ];
}

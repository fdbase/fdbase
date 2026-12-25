import { Mic } from "lucide-react";
import { createElement, lazy } from "react";

import type { ShellPluginDefinition, ShellViewRenderContext } from "./plugin-registry.ts";
import { useShellAuth, useShellNavigation, useShellSpace } from "./shell-hooks.ts";

/**
 * ADR-0006 Stage 3A: `hub`, `projects`, and `calendar` have been physically excised to
 * `fdbase/workspace-suite`. Only `builtin:meetings` (carrying ADR-0011 voice & voiceprints
 * governance) remains compile-time optional until Stage 3B extraction, and is still completely
 * pruned by Vite when `VITE_FDBASE_PROFILE` is `"minimal"`, `"base"`, or `"fde"`.
 */
export const WORKSPACE_SHELL_PLUGIN_IDS = ["builtin:meetings"] as const;

export function createWorkspaceShellPlugins(): ReadonlyArray<ShellPluginDefinition> {
  const MeetingsView = lazy(() =>
    import("../components/MeetingsView.tsx").then((m) => ({ default: m.MeetingsView })),
  );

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

  return [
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
  ];
}

/**
 * Workbench view router barrel.
 * Mounts ONLY the active view via `<If>` so inactive views hold zero shortcuts or focus scopes.
 * Legacy `pages` / `tables` / `files` routes automatically map into the unified `WorkspaceView`.
 */
import { type JSX, View } from "nsh";
import { activeRoute } from "../lib/store";
import { AgentWorkbenchView } from "./AgentWorkbenchView";
import { ApprovalsView } from "./ApprovalsView";
import { BotsView } from "./BotsView";
import { CalendarView } from "./CalendarView";
import { FilesView } from "./FilesView";
import { HomeView } from "./HomeView";
import { MeetingsView } from "./MeetingsView";
import { MemoryView } from "./MemoryView";
import { PageEditorCanvas, PagesView } from "./PagesView";
import { PluginsView } from "./PluginsView";
import { SettingsView } from "./SettingsView";
import { TableCanvas, TablesView } from "./TablesView";
import { WorkflowsView } from "./workflows/WorkflowsView";
import { WorkspaceView } from "./WorkspaceView";

export {
  AgentWorkbenchView,
  ApprovalsView,
  BotsView,
  CalendarView,
  FilesView,
  HomeView,
  MeetingsView,
  MemoryView,
  PageEditorCanvas,
  PagesView,
  PluginsView,
  SettingsView,
  TableCanvas,
  TablesView,
  WorkflowsView,
  WorkspaceView,
};

function isWorkspaceRoute(route: string): boolean {
  return route === "workspace" || route === "pages" || route === "tables" || route === "files";
}

export function WorkbenchViewRouter(): JSX.Element {
  return (
    <View class="flex-1 overflow-hidden">
      <If when={activeRoute() === "home"}>
        <HomeView />
      </If>
      <If when={isWorkspaceRoute(activeRoute())}>
        <WorkspaceView />
      </If>
      <If when={activeRoute() === "memory"}>
        <MemoryView />
      </If>
      <If when={activeRoute() === "agent"}>
        <AgentWorkbenchView />
      </If>
      <If when={activeRoute() === "bots"}>
        <BotsView />
      </If>
      <If when={activeRoute() === "calendar"}>
        <CalendarView />
      </If>
      <If when={activeRoute() === "meetings"}>
        <MeetingsView />
      </If>
      <If when={activeRoute() === "workflows"}>
        <WorkflowsView />
      </If>
      <If when={activeRoute() === "plugins"}>
        <PluginsView />
      </If>
      <If when={activeRoute() === "settings"}>
        <SettingsView />
      </If>
    </View>
  );
}

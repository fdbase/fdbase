/**
 * Workbench view router barrel.
 * Imports the 5 Knowledge/Data views (`@ui-workspace`) and 2 Agent/Control views (`@ui-agent`),
 * mounting ONLY the active view via `<If>` so inactive views hold zero shortcuts or focus scopes.
 */
import { type JSX, View } from "nsh";
import { activeRoute } from "../lib/store";
import { AgentWorkbenchView } from "./AgentWorkbenchView";
import { BotsView } from "./BotsView";
import { FilesView } from "./FilesView";
import { HomeView } from "./HomeView";
import { MemoryView } from "./MemoryView";
import { PagesView } from "./PagesView";
import { PluginsView } from "./PluginsView";
import { SettingsView } from "./SettingsView";
import { TablesView } from "./TablesView";

export {
  AgentWorkbenchView,
  BotsView,
  FilesView,
  HomeView,
  MemoryView,
  PagesView,
  PluginsView,
  SettingsView,
  TablesView,
};

export function WorkbenchViewRouter(): JSX.Element {
  return (
    <View class="flex-1 overflow-hidden">
      <If when={activeRoute() === "home"}>
        <HomeView />
      </If>
      <If when={activeRoute() === "pages"}>
        <PagesView />
      </If>
      <If when={activeRoute() === "tables"}>
        <TablesView />
      </If>
      <If when={activeRoute() === "files"}>
        <FilesView />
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
      <If when={activeRoute() === "plugins"}>
        <PluginsView />
      </If>
      <If when={activeRoute() === "settings"}>
        <SettingsView />
      </If>
    </View>
  );
}

/**
 * PluginsView — First-level full-screen Plugin Marketplace route (`⌘7`).
 * Shares the exact same ZCode-style store & detail view as Settings → Plugins.
 */
import { type JSX, Scroll, View } from "nsh";
import { PluginsSettingsPane } from "./settings/PluginsSettingsPane";

export function PluginsView(): JSX.Element {
  return (
    <Scroll
      testID="plugins-view"
      class="flex-1 bg-background"
      contentClass="px-10 py-8 items-center"
    >
      <View class="w-full max-w-[1000px]">
        <PluginsSettingsPane />
      </View>
    </Scroll>
  );
}

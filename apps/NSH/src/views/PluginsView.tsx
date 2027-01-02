/**
 * PluginsView — First-level full-screen Plugin Marketplace route (`⌘7`).
 * Store browse list preserves its centered `px-10 py-8` & `max-w-[1000px]` frame,
 * while opening any plugin detail renders `PluginDetailView` edge-to-edge full-bleed
 * at the very top of the scroll canvas.
 */
import { type JSX, Scroll } from "nsh";
import { PluginsSettingsPane } from "./settings/PluginsSettingsPane";

export function PluginsView(): JSX.Element {
  return (
    <Scroll
      testID="plugins-view"
      class="flex-1 bg-background"
      contentClass="w-full"
    >
      <PluginsSettingsPane fullBleed={true} />
    </Scroll>
  );
}

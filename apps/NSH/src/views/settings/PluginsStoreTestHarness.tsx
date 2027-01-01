/**
 * Minimal headless test harness mounting PluginsSettingsPane with activeRoute & activeThemePreset readout.
 */
import { type JSX, mount, Scroll, Text, View } from "nsh";
import { setNativeBridgeMock } from "../../lib/native";
import { activeRoute, activeSpaceId, activeThemePreset } from "../../lib/store";
import { ToneToastHost } from "../../ui";
import { PluginsSettingsPane } from "./PluginsSettingsPane";

setNativeBridgeMock({
  harnessRegistry: async () => [
    {
      id: "claude",
      name: "Claude Code",
      tier: "L1",
      command: "claude",
      available: true,
      version: "1.0.24",
    },
  ],
});

function PluginsStoreTestHarness(): JSX.Element {
  activeSpaceId.set("default");
  activeThemePreset.set("tone-paper-light");
  return (
    <View class="flex-1 bg-background">
      <View class="flex-row items-center gap-3 px-2">
        <Text testID="harness-route" class="text-xs text-ink-tertiary">
          {`route:${activeRoute()}`}
        </Text>
        <Text testID="harness-theme" class="text-xs text-ink-tertiary">
          {`theme:${activeThemePreset()}`}
        </Text>
      </View>
      <Scroll class="flex-1" contentClass="px-10 py-8 items-center">
        <View class="w-full max-w-[1000px]">
          <PluginsSettingsPane />
        </View>
      </Scroll>
      <ToneToastHost />
    </View>
  );
}

mount(PluginsStoreTestHarness);
